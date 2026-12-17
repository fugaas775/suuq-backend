import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';

export interface SharedLesson {
  day: string;
  topic: string;
  objectives: string;
  activities: string;
  materials: string;
  assessment: string;
  edited: boolean;
}

/**
 * One class's weekly lesson plan that a teacher chose to show other
 * teachers, from the free maker at pos.suuq-s.com/lesson-plans.
 *
 * The maker itself keeps nothing on a server; a row exists here only because
 * the teacher tapped "Share". It belongs to no tenant and no account: the
 * teacher is known only by what they typed (school, and their name if they
 * asked for it to show) and by a token their phone keeps, whose hash is
 * `ownerKey`, so they alone can take it down again.
 */
@Entity('shared_lesson_plans')
@Index('idx_shared_lesson_plans_browse', ['grade', 'weekFrom'])
@Index('idx_shared_lesson_plans_client', ['clientId', 'createdAt'])
export class SharedLessonPlan {
  @PrimaryGeneratedColumn('increment')
  id!: number;

  @Column({ type: 'varchar', length: 8 })
  grade!: string;

  @Column({ type: 'varchar', length: 80 })
  subjectKey!: string;

  @Column({ type: 'varchar', length: 80 })
  subjectLabel!: string;

  @Column({ type: 'varchar', length: 40, nullable: true })
  bookId!: string | null;

  /** The Monday of the week, YYYY-MM-DD. */
  @Column({ type: 'date' })
  weekFrom!: string;

  @Column({ type: 'varchar', length: 120 })
  school!: string;

  @Column({ type: 'varchar', length: 80, nullable: true })
  district!: string | null;

  /** Null unless the teacher ticked "show my name". */
  @Column({ type: 'varchar', length: 80, nullable: true })
  teacherName!: string | null;

  @Column({ type: 'varchar', length: 4, default: 'so' })
  lang!: string;

  @Column({ type: 'jsonb' })
  lessons!: SharedLesson[];

  @Column({ type: 'int', default: 0 })
  lessonCount!: number;

  @Column({ type: 'int', default: 0 })
  editedCount!: number;

  /** A random id the phone made up; rate limits and "one per class per week". */
  @Column({ type: 'varchar', length: 64 })
  clientId!: string;

  /** sha256 of the token only the sharing phone holds. */
  @Column({ type: 'varchar', length: 64 })
  ownerKey!: string;

  /** Hashes of who reported it, so one person counts once. */
  @Column({ type: 'jsonb', default: () => "'[]'" })
  reporters!: string[];

  @Column({ type: 'int', default: 0 })
  reportCount!: number;

  @Column({ type: 'timestamptz', nullable: true })
  hiddenAt!: Date | null;

  /** 'reports' (hidden by itself) or 'moderator'. */
  @Column({ type: 'varchar', length: 24, nullable: true })
  hiddenReason!: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;
}
