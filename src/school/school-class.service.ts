import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';
import { LessonAttendanceMark } from '../attendance/entities/lesson-attendance-mark.entity';
import { BranchStaffAssignment } from '../branch-staff/entities/branch-staff-assignment.entity';
import { BranchEmployee } from '../payroll/entities/branch-employee.entity';
import {
  PosSuspendedCart,
  PosSuspendedCartStatus,
} from '../pos-sync/entities/pos-suspended-cart.entity';
import { SchoolClass, SchoolClassStatus } from './entities/school-class.entity';
import { SchoolLessonPlan } from './entities/school-lesson-plan.entity';
import { SchoolTextbookLoan } from './entities/school-textbook-loan.entity';
import { SchoolTextbookTitle } from './entities/school-textbook-title.entity';
import { SchoolTimetable } from './entities/school-timetable.entity';
import { SCHOOL_CLASS_CAPABILITY_PREFIX } from './school-class-scope.policy';
import {
  CreateSchoolClassDto,
  ListSchoolClassesQueryDto,
  ReorderSchoolClassesDto,
  UpdateSchoolClassDto,
} from './dto/school-class.dto';
import { SchoolRoomService } from './school-room.service';

const foldCode = (v: unknown) =>
  String(v ?? '')
    .trim()
    .toLowerCase();

/** What a class rename carried across, table by table. */
export type ClassRekeyCounts = {
  timetableSlots: number;
  timetableShifts: number;
  staffGrants: number;
  textbookTitles: number;
  textbookLoans: number;
  lessonPlans: number;
  lessonAttendance: number;
};

/**
 * The branch's class registry.
 *
 * See {@link SchoolClass} for why this exists at all rather than living in a
 * product attribute. The one rule worth restating here: a class code is
 * compared CASE-INSENSITIVELY within a branch. The register keys folios,
 * tuition lines and roster-import dedupe on the lowercased code, so a school
 * that adds "3A" when "3a" exists has created a collision the rest of the system
 * cannot see — two classes on the board, one set of pupils, and a fee that
 * depends on which row was read last.
 */
/** Today on the school's wall calendar (EAT, UTC+3): 'YYYY-MM-DD'. */
const eatToday = () =>
  new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString().slice(0, 10);

@Injectable()
export class SchoolClassService {
  constructor(
    @InjectRepository(SchoolClass)
    private readonly repo: Repository<SchoolClass>,
    @InjectRepository(PosSuspendedCart)
    private readonly cartRepo: Repository<PosSuspendedCart>,
    // Read-only: the registry names a home room teacher, it never writes one.
    @InjectRepository(BranchEmployee)
    private readonly employees: Repository<BranchEmployee>,
    private readonly roomsSvc: SchoolRoomService = null,
  ) {}

  private toResponse(row: SchoolClass) {
    return {
      id: Number(row.id),
      branchId: row.branchId,
      code: row.code,
      name: row.name ?? null,
      gradeCode: row.gradeCode ?? null,
      section: row.section ?? null,
      sortOrder: row.sortOrder ?? 0,
      feeProductId: row.feeProductId ?? null,
      capacity: row.capacity ?? null,
      roomId: row.roomId ?? null,
      homeroomEmployeeId: row.homeroomEmployeeId ?? null,
      homeroomTeacherName: row.homeroomTeacherName ?? null,
      status: row.status,
      metadata: row.metadata ?? null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  /** The row for a code, matched the way the register matches it. */
  private async findByCode(branchId: number, code: string) {
    const wanted = String(code || '').trim();
    if (!wanted) return null;
    return this.repo
      .createQueryBuilder('c')
      .where('c."branchId" = :branchId', { branchId })
      .andWhere('LOWER(c.code) = LOWER(:code)', { code: wanted })
      .getOne();
  }

  /**
   * The spelling this branch already uses for a grade.
   *
   * A grade is a grouping key typed by hand, once per section, so the second
   * section of Grade 3 is as likely to be entered as "grade 3" as "Grade 3".
   * Left alone, the board would show two grades holding one section each and
   * the fee roll would report them separately. Matched case-insensitively and
   * stored in whatever spelling the FIRST section of the grade used, which is
   * the same rule `code` follows and the reason `gradeCode` has its own
   * lowercased index.
   */
  private async canonicalGradeCode(branchId: number, gradeCode: string) {
    const wanted = String(gradeCode || '').trim();
    if (!wanted) return null;
    const sibling = await this.repo
      .createQueryBuilder('c')
      .where('c."branchId" = :branchId', { branchId })
      .andWhere('LOWER(c."gradeCode") = LOWER(:grade)', { grade: wanted })
      .orderBy('c."sortOrder"', 'ASC')
      .getOne();
    if (sibling?.gradeCode) return sibling.gradeCode;

    // A grade taking its first section usually already exists as an
    // UNSECTIONED class of that name — splitting 3aad is how sections normally
    // arrive — so its own spelling is the school's.
    const asClass = await this.findByCode(branchId, wanted);
    return asClass?.code || wanted;
  }

  /**
   * Refuse a second section 'A' in one grade.
   *
   * The database refuses it too (a partial unique index), but a 500 from a
   * constraint is not an answer a school can act on, and this is a typo an
   * office makes routinely: the sections of a grade are added one at a time,
   * days apart, by whoever is at the desk.
   */
  private async assertSectionFree(
    branchId: number,
    gradeCode: string,
    section: string,
    exceptId?: number,
  ) {
    const clash = await this.repo
      .createQueryBuilder('c')
      .where('c."branchId" = :branchId', { branchId })
      .andWhere('LOWER(c."gradeCode") = LOWER(:grade)', { grade: gradeCode })
      .andWhere('LOWER(c."section") = LOWER(:section)', { section })
      .getOne();
    if (clash && Number(clash.id) !== Number(exceptId)) {
      throw new ConflictException(
        `Section "${clash.section}" of ${clash.gradeCode} already exists — it is "${clash.code}".`,
      );
    }
  }

  /**
   * Resolve the grade/section pair a write is asking for, or throw.
   *
   * Returns `undefined` for a field the caller did not mention, so a PATCH that
   * only moves a class's fee product does not silently un-section it.
   */
  private async resolvePlacement(
    branchId: number,
    dto: { gradeCode?: string | null; section?: string | null },
    current: { gradeCode: string | null; section: string | null },
    exceptId?: number,
  ) {
    const touchesGrade = dto.gradeCode !== undefined;
    const touchesSection = dto.section !== undefined;
    if (!touchesGrade && !touchesSection) return {};

    const nextGradeRaw = touchesGrade
      ? String(dto.gradeCode ?? '').trim()
      : String(current.gradeCode ?? '').trim();
    const nextSection = touchesSection
      ? String(dto.section ?? '').trim()
      : String(current.section ?? '').trim();

    // A section that names no grade cannot be grouped — it would render as a
    // stray letter on the board and roll up to nothing in the fee report.
    if (nextSection && !nextGradeRaw) {
      throw new BadRequestException(
        'A section must say which grade it belongs to.',
      );
    }

    const gradeCode = nextGradeRaw
      ? await this.canonicalGradeCode(branchId, nextGradeRaw)
      : null;
    if (gradeCode && nextSection) {
      await this.assertSectionFree(branchId, gradeCode, nextSection, exceptId);
    }
    return { gradeCode, section: nextSection || null };
  }

  /**
   * The home room teacher a write is asking for, or `undefined` when the
   * caller never mentioned one.
   *
   * Three outcomes, and the difference between the first two is the whole
   * reason this returns `undefined` rather than null: a PATCH that only moves
   * a class's fee product must not un-assign its teacher, while a PATCH
   * carrying `homeroomEmployeeId: null` must.
   *
   * The name is read off the employee row, never taken from the client, so the
   * denormalised copy cannot drift from the id beside it.
   */
  private async resolveHomeroom(
    branchId: number,
    dto: { homeroomEmployeeId?: number | null },
  ): Promise<{ id: number | null; name: string | null } | undefined> {
    if (dto.homeroomEmployeeId === undefined) return undefined;
    const id = Number(dto.homeroomEmployeeId ?? NaN);
    if (!Number.isFinite(id) || id <= 0) return { id: null, name: null };

    const employee = await this.employees.findOne({ where: { id, branchId } });
    // Named rather than silently dropped: assigning a class to somebody who
    // is not on this branch's staff list is a mis-click in a long picker, and
    // a class that quietly kept its old teacher is how an office comes to
    // believe a register is somebody's job when it is nobody's.
    if (!employee) {
      throw new BadRequestException(
        'That home room teacher is not on this branch’s staff list.',
      );
    }
    return { id: Number(employee.id), name: employee.fullName || null };
  }

  /**
   * The classes the signed-in user is home room teacher of.
   *
   * Mirrors `SchoolTimetableService.mine`: the user id comes from the token,
   * is joined to this branch's employee row (an active one in preference to a
   * closed one), and an account with no staff row gets an EMPTY answer rather
   * than an error — every login that is not a teacher asks this question on
   * its way into Attendance, and a 404 there would be a broken tab.
   *
   * Returns the whole class rows, not just codes, so the till can render the
   * teacher's own class without a second read of the registry.
   */
  async mine(branchId: number, userId: number | null) {
    const empty = {
      employee: null as null | {
        id: number;
        fullName: string;
        jobTitle: string | null;
      },
      items: [] as ReturnType<SchoolClassService['toResponse']>[],
    };
    if (!userId) return empty;

    const rows = await this.employees.find({ where: { branchId, userId } });
    const employee =
      rows.find((r) => String(r.status).toUpperCase() !== 'INACTIVE') ??
      rows[0] ??
      null;
    if (!employee) return empty;

    const id = Number(employee.id);
    // A teacher who has LEFT answers for no class. Their staff row still
    // names them (so what they recorded keeps its name), but the home room
    // is what now gives a login its students, their marks and their
    // families' messages — and a leaver's login kept all three.
    if (String(employee.status).toUpperCase() === 'INACTIVE') {
      return {
        employee: {
          id,
          fullName: employee.fullName,
          jobTitle: employee.jobTitle ?? null,
        },
        items: [],
      };
    }
    const classes = await this.repo
      .createQueryBuilder('c')
      .where('c."branchId" = :branchId', { branchId })
      .andWhere('c."homeroomEmployeeId" = :id', { id })
      .orderBy('c."sortOrder"', 'ASC')
      .addOrderBy('c.code', 'ASC')
      .getMany();

    return {
      employee: {
        id,
        fullName: employee.fullName,
        jobTitle: employee.jobTitle ?? null,
      },
      items: classes.map((row) => this.toResponse(row)),
    };
  }

  async list(query: ListSchoolClassesQueryDto) {
    const qb = this.repo
      .createQueryBuilder('c')
      .where('c."branchId" = :branchId', { branchId: query.branchId });

    const status = String(query.status || '')
      .trim()
      .toUpperCase();
    if (
      status &&
      Object.values(SchoolClassStatus).includes(status as SchoolClassStatus)
    ) {
      qb.andWhere('c.status = :status', { status });
    }

    const gradeCode = String(query.gradeCode || '').trim();
    if (gradeCode) {
      qb.andWhere('LOWER(c."gradeCode") = LOWER(:gradeCode)', { gradeCode });
    }

    // Teaching order first, then code — a school reads KG before Grade 1, and
    // sorting by code alone puts '10th' before '1aad' before '2aad'.
    const rows = await qb
      .orderBy('c."sortOrder"', 'ASC')
      .addOrderBy('c.code', 'ASC')
      .take(500)
      .getMany();
    const counts = await this.countEnrolledByClass(query.branchId);
    return {
      items: rows.map((r) => ({
        ...this.toResponse(r),
        // How many pupils sit in the class right now. Every surface that
        // lists classes for READING hides the empty ones off this, including
        // the ones that never load the roll (Branch Staff, the timetable).
        // Left off altogether when the count could not be read, which the
        // client takes as "unknown, show the class".
        ...(counts
          ? {
              studentCount:
                counts.get(
                  String(r.code || '')
                    .trim()
                    .toLowerCase(),
                ) ?? 0,
            }
          : {}),
      })),
    };
  }

  /**
   * Live pupils per class code (lower-cased), the grouped form of
   * `countEnrolled`. Null when the read fails: a registry that cannot say how
   * full its classes are must still list them.
   */
  private async countEnrolledByClass(
    branchId: number,
  ): Promise<Map<string, number> | null> {
    try {
      const raw: Array<{ code: string | null; n: string | number }> =
        await this.cartRepo
          .createQueryBuilder('c')
          .select(`LOWER(TRIM(c."cartSnapshot"->>'hotelRoomNumber'))`, 'code')
          .addSelect('COUNT(*)', 'n')
          .where('c."branchId" = :branchId', { branchId })
          .andWhere('c.status = :status', {
            status: PosSuspendedCartStatus.SUSPENDED,
          })
          .andWhere(`COALESCE(c."cartSnapshot"->>'paid', '') <> 'voided'`)
          .andWhere(`COALESCE(c."cartSnapshot"->>'hotelRoomNumber', '') <> ''`)
          // A pupil marked as having left keeps the record and the class
          // code, and sits in no class — the client's `isLiveStudentFolio`.
          .andWhere(
            `UPPER(COALESCE(c."cartSnapshot"->>'schoolStatus', '')) <> 'INACTIVE'`,
          )
          .groupBy(`LOWER(TRIM(c."cartSnapshot"->>'hotelRoomNumber'))`)
          .getRawMany();
      const out = new Map<string, number>();
      for (const row of raw || []) {
        const code = String(row?.code || '').trim();
        if (code) out.set(code, Number(row.n) || 0);
      }
      return out;
    } catch {
      return null;
    }
  }

  async create(dto: CreateSchoolClassDto) {
    const code = String(dto.code || '').trim();
    const clash = await this.findByCode(dto.branchId, code);
    if (clash) {
      throw new ConflictException(
        `Class "${clash.code}" already exists for this branch.`,
      );
    }

    const status = String(dto.status || '')
      .trim()
      .toUpperCase();
    const placement = await this.resolvePlacement(dto.branchId, dto, {
      gradeCode: null,
      section: null,
    });
    const homeroom = await this.resolveHomeroom(dto.branchId, dto);
    if (dto.roomId != null)
      await this.roomsSvc.assertOnBranch(dto.branchId, Number(dto.roomId));
    const row = this.repo.create({
      branchId: dto.branchId,
      code,
      name: dto.name ? String(dto.name).trim() : null,
      gradeCode: placement.gradeCode ?? null,
      section: placement.section ?? null,
      // Appended to the end when unstated, so classes created one at a time
      // arrive in the order they were typed rather than all at 0. A SECTION
      // lands beside the sections it belongs to instead — see below.
      sortOrder:
        dto.sortOrder ??
        (await this.nextSortOrder(dto.branchId, placement.gradeCode ?? null)),
      feeProductId: dto.feeProductId ?? null,
      capacity: dto.capacity ?? null,
      roomId: dto.roomId == null ? null : Number(dto.roomId),
      homeroomEmployeeId: homeroom?.id ?? null,
      homeroomTeacherName: homeroom?.name ?? null,
      ...(homeroom?.id ? { metadata: { homeroomSince: eatToday() } } : {}),
      status:
        status === SchoolClassStatus.INACTIVE
          ? SchoolClassStatus.INACTIVE
          : SchoolClassStatus.ACTIVE,
    });
    return this.toResponse(await this.repo.save(row));
  }

  /**
   * Where a new class sorts.
   *
   * Plain classes go on the end, spaced by ten. A SECTION goes immediately
   * after the last section of its own grade, in the gap that spacing leaves —
   * which is why the spacing is ten and not one. Grade 3's sections sort
   * 30, 31, 32 and Grade 4 still starts at 40, so the teaching order a school
   * dragged into place survives it splitting a grade three years later.
   *
   * Nine sections fill the gap. A tenth would land on the next grade's number,
   * so it falls back to the end of the list rather than interleaving — the
   * frontend groups by grade regardless of sort order, so the worst case is one
   * grade's sections shown last, not a scrambled board.
   */
  private async nextSortOrder(branchId: number, gradeCode?: string | null) {
    const grade = String(gradeCode || '').trim();
    if (grade) {
      const siblings = await this.repo
        .createQueryBuilder('c')
        .select('MAX(c."sortOrder")', 'max')
        .where('c."branchId" = :branchId', { branchId })
        .andWhere(
          '(LOWER(c."gradeCode") = LOWER(:grade) OR LOWER(c.code) = LOWER(:grade))',
          { grade },
        )
        .getRawOne<{ max: number | null }>();
      const after = Number(siblings?.max ?? NaN);
      if (Number.isFinite(after)) {
        const taken = await this.repo
          .createQueryBuilder('c')
          .where('c."branchId" = :branchId', { branchId })
          .andWhere('c."sortOrder" = :sortOrder', { sortOrder: after + 1 })
          .getCount();
        if (!taken) return after + 1;
      }
    }
    const last = await this.repo
      .createQueryBuilder('c')
      .select('MAX(c."sortOrder")', 'max')
      .where('c."branchId" = :branchId', { branchId })
      .getRawOne<{ max: number | null }>();
    return Number(last?.max ?? -10) + 10;
  }

  async update(id: number, dto: UpdateSchoolClassDto) {
    const row = await this.repo.findOne({
      where: { id, branchId: dto.branchId },
    });
    if (!row) throw new NotFoundException('Class not found for this branch.');
    const previousCode = row.code;

    if (dto.code !== undefined) {
      const code = String(dto.code).trim();
      const clash = await this.findByCode(dto.branchId, code);
      if (clash && Number(clash.id) !== Number(row.id)) {
        throw new ConflictException(
          `Class "${clash.code}" already exists for this branch.`,
        );
      }
      row.code = code;
    }

    if (dto.name !== undefined) {
      row.name = dto.name ? String(dto.name).trim() : null;
    }

    // Only when the caller mentioned one of them: a PATCH that merely re-points
    // a class's fee product must not un-section it.
    const placement = await this.resolvePlacement(
      dto.branchId,
      dto,
      { gradeCode: row.gradeCode ?? null, section: row.section ?? null },
      Number(row.id),
    );
    if (placement.gradeCode !== undefined) row.gradeCode = placement.gradeCode;
    if (placement.section !== undefined) row.section = placement.section;
    if (dto.sortOrder !== undefined) row.sortOrder = dto.sortOrder;
    // Explicit null clears the link — a class can be un-priced again, which is
    // what happens when the fee product it named is retired.
    if (dto.feeProductId !== undefined) {
      row.feeProductId = dto.feeProductId ?? null;
    }
    if (dto.capacity !== undefined) row.capacity = dto.capacity ?? null;
    if (dto.roomId !== undefined) {
      if (dto.roomId !== null)
        await this.roomsSvc.assertOnBranch(dto.branchId, Number(dto.roomId));
      row.roomId = dto.roomId === null ? null : Number(dto.roomId);
    }
    const homeroom = await this.resolveHomeroom(dto.branchId, dto);
    if (homeroom !== undefined) {
      /* WHEN the class changed hands is kept (teacher feedback, 2026-12-13):
         the register a new home room teacher answers for starts the day they
         are named, not thirty days before under somebody else. */
      if (Number(row.homeroomEmployeeId ?? 0) !== Number(homeroom.id ?? 0)) {
        /* …and a class handed BACK to the teacher who had it (a mis-pick
           corrected) gets their date back, or the correction would wipe
           their register history — and could be used to. */
        const meta = (row.metadata ?? {}) as {
          homeroomSince?: string | null;
          homeroomPrev?: { id: number; since: string | null } | null;
        };
        const prev = meta.homeroomPrev ?? null;
        const returning =
          homeroom.id != null &&
          prev &&
          Number(prev.id) === Number(homeroom.id);
        row.metadata = {
          ...meta,
          homeroomPrev:
            row.homeroomEmployeeId != null
              ? {
                  id: Number(row.homeroomEmployeeId),
                  since: meta.homeroomSince ?? null,
                }
              : prev,
          homeroomSince: !homeroom.id
            ? null
            : returning
              ? prev.since
              : eatToday(),
        };
      }
      row.homeroomEmployeeId = homeroom.id;
      row.homeroomTeacherName = homeroom.name;
    }
    if (dto.status !== undefined) {
      const status = String(dto.status).trim().toUpperCase();
      if (
        Object.values(SchoolClassStatus).includes(status as SchoolClassStatus)
      ) {
        row.status = status as SchoolClassStatus;
      }
    }

    if (String(previousCode) === String(row.code)) {
      return this.toResponse(await this.repo.save(row));
    }

    // A RENAME: the class is now called something else, and everything this
    // server keys by the class code has to follow it in the same transaction
    // — otherwise the timetable names a class that no longer exists, a
    // teacher's SCHOOL_CLASS grant points at nothing (and their register
    // locks them out of their own class), the shelf and the loans sit under
    // the old name, and a lesson plan or lesson mark can no longer be found
    // from the class. All or nothing: a rename that half-moved is worse than
    // one refused.
    //
    // NOT moved here: the pupils' folios and the pupils' DAY register. Seller
    // HQ's rename re-tags every folio and calls attendance/students/reclass
    // itself, and doing either twice would fight it.
    const { saved, rekeyed } = await this.repo.manager.transaction(
      async (em) => {
        const saved = await em.getRepository(SchoolClass).save(row);
        const rekeyed = await this.rekeyClassCode(
          em,
          row.branchId,
          previousCode,
          row.code,
        );
        return { saved, rekeyed };
      },
    );
    return { ...this.toResponse(saved), rekeyed };
  }

  /**
   * Move every class-keyed record on the branch from `from` to `to`.
   *
   * Two spellings are in play. The timetable and a staff grant carry the
   * registry's own spelling, so a re-case ("3a" → "3A") rewrites them too.
   * The textbook, lesson-plan and lesson-attendance tables store the code
   * LOWERCASED, so a re-case changes nothing there and they are skipped.
   *
   * Where the new code already holds a row the old one would collide with
   * (a lesson marked under both, a title listed under both — possible only
   * for a code that was used before), the old row is left where it is
   * rather than failing the rename on the table's unique index.
   */
  private async rekeyClassCode(
    em: EntityManager,
    branchId: number,
    from: string,
    to: string,
  ): Promise<ClassRekeyCounts> {
    const counts: ClassRekeyCounts = {
      timetableSlots: 0,
      timetableShifts: 0,
      staffGrants: 0,
      textbookTitles: 0,
      textbookLoans: 0,
      lessonPlans: 0,
      lessonAttendance: 0,
    };
    const fromKey = foldCode(from);
    const toKey = foldCode(to);

    // The timetable: one document, locked and rewritten.
    const timetables = em.getRepository(SchoolTimetable);
    const doc = await timetables.findOne({
      where: { branchId },
      lock: { mode: 'pessimistic_write' },
    });
    if (doc) {
      const slots = (Array.isArray(doc.slots) ? doc.slots : []).map((slot) => {
        if (foldCode(slot?.classCode) !== fromKey) return slot;
        counts.timetableSlots += 1;
        return { ...slot, classCode: to };
      });
      const shifts = (Array.isArray(doc.shifts) ? doc.shifts : []).map(
        (shift) => {
          const codes = Array.isArray(shift?.classCodes)
            ? shift.classCodes
            : [];
          if (!codes.some((c) => foldCode(c) === fromKey)) return shift;
          counts.timetableShifts += 1;
          const next: string[] = [];
          for (const c of codes) {
            const code = foldCode(c) === fromKey ? to : c;
            if (!next.some((n) => foldCode(n) === foldCode(code)))
              next.push(code);
          }
          return { ...shift, classCodes: next };
        },
      );
      // The bell's own class lists too. A period kept for some classes
      // (a second bell — KG beside the grades) names them by code; left on
      // the old code, the renamed class had no period at all: an empty grid,
      // every lesson "only for <old code>", and a week nobody could save.
      let periodsChanged = false;
      const periods = (Array.isArray(doc.periods) ? doc.periods : []).map(
        (period) => {
          const codes = Array.isArray(period?.classCodes)
            ? period.classCodes
            : [];
          if (!codes.some((c) => foldCode(c) === fromKey)) return period;
          periodsChanged = true;
          const next: string[] = [];
          for (const c of codes) {
            const code = foldCode(c) === fromKey ? to : c;
            if (!next.some((n) => foldCode(n) === foldCode(code)))
              next.push(code);
          }
          return { ...period, classCodes: next };
        },
      );
      if (counts.timetableSlots || counts.timetableShifts || periodsChanged) {
        doc.slots = slots;
        doc.shifts = shifts;
        doc.periods = periods;
        await timetables.save(doc);
      }
    }

    // The teachers' class grants: `SCHOOL_CLASS:<code>` on the assignment.
    const assignments = em.getRepository(BranchStaffAssignment);
    const staff = await assignments.find({ where: { branchId } });
    const prefix = SCHOOL_CLASS_CAPABILITY_PREFIX;
    for (const assignment of staff) {
      const caps = Array.isArray(assignment.capabilities)
        ? assignment.capabilities
        : [];
      let touched = false;
      const next: string[] = [];
      for (const cap of caps) {
        const raw = String(cap ?? '').trim();
        const isOld =
          raw.toUpperCase().startsWith(prefix) &&
          foldCode(raw.slice(prefix.length)) === fromKey;
        const value = isOld ? `${prefix}${to}` : cap;
        if (isOld) touched = true;
        // A login granted both the old and the new code keeps one grant.
        if (!next.some((n) => String(n).trim() === String(value).trim()))
          next.push(value);
      }
      if (touched) {
        await assignments.update({ id: assignment.id }, { capabilities: next });
        counts.staffGrants += 1;
      }
    }

    if (fromKey === toKey) return counts;

    const moved = async (
      entity:
        | typeof SchoolTextbookTitle
        | typeof SchoolTextbookLoan
        | typeof SchoolLessonPlan
        | typeof LessonAttendanceMark,
      clash: string | null,
    ) => {
      const qb = em
        .createQueryBuilder()
        .update(entity)
        .set({ classCode: toKey })
        .where('"branchId" = :branchId', { branchId })
        .andWhere('"classCode" = :fromKey', { fromKey });
      if (clash) qb.andWhere(clash, { toKey });
      const result = await qb.execute();
      return result.affected ?? 0;
    };

    counts.textbookTitles = await moved(
      SchoolTextbookTitle,
      `NOT EXISTS (SELECT 1 FROM "pos_school_textbook_titles" t2
         WHERE t2."branchId" = "pos_school_textbook_titles"."branchId"
           AND t2."classCode" = :toKey
           AND LOWER(t2."title") = LOWER("pos_school_textbook_titles"."title"))`,
    );
    // A loan's unique key is (branch, pupil, title) — the class is not in it.
    counts.textbookLoans = await moved(SchoolTextbookLoan, null);
    counts.lessonPlans = await moved(
      SchoolLessonPlan,
      `NOT EXISTS (SELECT 1 FROM "pos_school_lesson_plans" p2
         WHERE p2."branchId" = "pos_school_lesson_plans"."branchId"
           AND p2."employeeId" = "pos_school_lesson_plans"."employeeId"
           AND p2."lessonDate" = "pos_school_lesson_plans"."lessonDate"
           AND p2."periodCode" = "pos_school_lesson_plans"."periodCode"
           AND p2."classCode" = :toKey)`,
    );
    counts.lessonAttendance = await moved(
      LessonAttendanceMark,
      `NOT EXISTS (SELECT 1 FROM "pos_branch_lesson_attendance" l2
         WHERE l2."branchId" = "pos_branch_lesson_attendance"."branchId"
           AND l2."subjectType" = "pos_branch_lesson_attendance"."subjectType"
           AND l2."subjectRef" = "pos_branch_lesson_attendance"."subjectRef"
           AND l2."attendanceDate" = "pos_branch_lesson_attendance"."attendanceDate"
           AND l2."periodCode" = "pos_branch_lesson_attendance"."periodCode"
           AND l2."classCode" = :toKey)`,
    );
    return counts;
  }

  async reorder(dto: ReorderSchoolClassesDto) {
    const ids = dto.order.map((entry) => Number(entry.id));
    const rows = await this.repo
      .createQueryBuilder('c')
      .where('c."branchId" = :branchId', { branchId: dto.branchId })
      .andWhere('c.id IN (:...ids)', { ids: ids.length ? ids : [0] })
      .getMany();

    const byId = new Map(rows.map((r) => [Number(r.id), r]));
    const touched: SchoolClass[] = [];
    for (const entry of dto.order) {
      const row = byId.get(Number(entry.id));
      // A row from another branch is skipped rather than 404ing the whole
      // gesture: reordering is a drag, and failing it wholesale for one stale id
      // would leave the list looking rearranged and stored unchanged.
      if (!row) continue;
      row.sortOrder = entry.sortOrder;
      touched.push(row);
    }
    if (touched.length) await this.repo.save(touched);
    return this.list({ branchId: dto.branchId });
  }

  /**
   * How many live student folios sit in a class.
   *
   * Mirrors the frontend's `isLiveStudentFolio`: a voided folio is not an
   * enrolled pupil. Used to refuse a delete that would strand children.
   */
  async countEnrolled(branchId: number, code: string) {
    return this.cartRepo
      .createQueryBuilder('c')
      .where('c."branchId" = :branchId', { branchId })
      .andWhere('c.status = :status', {
        status: PosSuspendedCartStatus.SUSPENDED,
      })
      .andWhere(`LOWER(c."cartSnapshot"->>'hotelRoomNumber') = LOWER(:code)`, {
        code,
      })
      .andWhere(`COALESCE(c."cartSnapshot"->>'paid', '') <> 'voided'`)
      .getCount();
  }

  /**
   * Remove a class outright — only ever a typo being undone.
   *
   * Refused the moment a pupil is in it, and the message says how many, because
   * the alternative to refusing is a roll of children whose class no longer
   * exists: their folios keep the code, the board shows it as "not in the
   * registry", and nothing can price or bill them. A school that has stopped
   * running a grade wants INACTIVE, which keeps the record and the history.
   */
  async remove(id: number, branchId: number) {
    const row = await this.repo.findOne({ where: { id, branchId } });
    if (!row) throw new NotFoundException('Class not found for this branch.');

    const enrolled = await this.countEnrolled(branchId, row.code);
    if (enrolled > 0) {
      throw new ConflictException(
        `${enrolled} student${enrolled === 1 ? ' is' : 's are'} enrolled in "${row.code}". Move them first, or set the class inactive to stop new enrolments while keeping their records.`,
      );
    }

    await this.repo.delete({ id: row.id });
    return { deleted: true, id: Number(row.id), code: row.code };
  }
}
