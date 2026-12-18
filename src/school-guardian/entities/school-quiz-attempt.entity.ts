import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';

/**
 * One sitting of a quiz by one pupil, marked by Suuq POS — the result that
 * used to stay with Google under whatever name the child typed.
 *
 * `answers` keeps what the pupil chose for each question, as an index into
 * the question's own (unshuffled) options, so a sitting can be re-read after
 * the fact. `takenBy` says whose login it was sat on: the pupil's own, or a
 * parent's phone.
 */
@Entity('pos_school_quiz_attempts')
@Index('idx_pos_school_quiz_attempts_pupil', ['folioId', 'resourceId'])
@Index('idx_pos_school_quiz_attempts_branch', ['branchId', 'resourceId'])
export class SchoolQuizAttempt {
  @PrimaryGeneratedColumn('increment', { type: 'bigint' })
  id!: number;

  @Column({ type: 'bigint' })
  resourceId!: number;

  @Column({ type: 'int' })
  branchId!: number;

  /** The pupil — pos_suspended_carts.id. */
  @Column({ type: 'bigint' })
  folioId!: number;

  /** { [questionId]: chosen option index | null } */
  @Column({ type: 'jsonb' })
  answers!: Record<string, number | null>;

  @Column({ type: 'int' })
  score!: number;

  @Column({ type: 'int' })
  total!: number;

  /** The planned exam this sitting belongs to; null = practice. */
  @Column({ type: 'bigint', nullable: true })
  examId!: number | null;

  @Column({ type: 'varchar', length: 12 })
  takenBy!: 'STUDENT' | 'GUARDIAN';

  @CreateDateColumn({ type: 'timestamptz' })
  submittedAt!: Date;
}
