import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

/**
 * A planned exam: one of the shelf's quizzes, set by a teacher for ONE class
 * to sit between two times, with a time limit and a number of tries.
 *
 * Keyed to the class the way homework is (lowercased code, no foreign keys,
 * the teacher's name kept as written). Cancelled with `isActive`, never
 * deleted: pupils may already have sat it.
 */
@Entity('pos_school_quiz_exams')
@Index('idx_pos_school_quiz_exams_branch_class', ['branchId', 'classCode'])
export class SchoolQuizExam {
  @PrimaryGeneratedColumn('increment', { type: 'bigint' })
  id!: number;

  @Column({ type: 'int' })
  branchId!: number;

  @Column({ type: 'bigint' })
  resourceId!: number;

  /** LOWERCASED class code. */
  @Column({ type: 'varchar', length: 64 })
  classCode!: string;

  @Column({ type: 'varchar', length: 120 })
  subject!: string;

  @Column({ type: 'varchar', length: 200 })
  title!: string;

  @Column({ type: 'timestamptz' })
  opensAt!: Date;

  @Column({ type: 'timestamptz' })
  closesAt!: Date;

  /** Minutes one sitting may take; null = until the exam closes. */
  @Column({ type: 'int', nullable: true })
  minutes!: number | null;

  @Column({ type: 'int', default: 1 })
  maxAttempts!: number;

  @Column({ type: 'int', nullable: true })
  employeeId!: number | null;

  @Column({ type: 'varchar', length: 160, nullable: true })
  teacherName!: string | null;

  @Column({ type: 'int', nullable: true })
  createdByUserId!: number | null;

  @Column({ type: 'boolean', default: true })
  isActive!: boolean;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt!: Date;
}

/**
 * A pupil opening an exam paper — the clock starts here, on the server, and
 * a try is used whether or not the paper is ever handed in. `attemptId` is
 * the marked sitting once it is.
 */
@Entity('pos_school_quiz_exam_starts')
@Index('uq_pos_school_quiz_exam_starts_try', ['examId', 'folioId', 'tryNo'], {
  unique: true,
})
export class SchoolQuizExamStart {
  @PrimaryGeneratedColumn('increment', { type: 'bigint' })
  id!: number;

  @Column({ type: 'bigint' })
  examId!: number;

  @Column({ type: 'int' })
  branchId!: number;

  @Column({ type: 'bigint' })
  folioId!: number;

  @Column({ type: 'int' })
  tryNo!: number;

  /** The shuffle of this paper — the marking rebuilds the order from it. */
  @Column({ type: 'int' })
  seed!: number;

  @Column({ type: 'varchar', length: 12 })
  takenBy!: 'STUDENT' | 'GUARDIAN';

  @Column({ type: 'bigint', nullable: true })
  attemptId!: number | null;

  @CreateDateColumn({ type: 'timestamptz' })
  startedAt!: Date;
}
