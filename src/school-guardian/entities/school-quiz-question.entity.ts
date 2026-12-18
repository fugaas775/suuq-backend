import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

/**
 * One multiple-choice question of an item bank, held in Suuq POS itself.
 *
 * The item banks began as links to Google Forms: a pupil left the app to
 * answer, and the result stayed with Google under whatever name they typed.
 * Holding the questions here is what lets a teacher plan an exam and a pupil
 * get a result on their own account (owner, 2026-12-18).
 *
 * `correctIndex` is the answer, an index into `options`. It is NULL until the
 * answer key is loaded — the public form gives the questions and the choices
 * but never the answers — and it NEVER leaves the server on a pupil's or a
 * family's read.
 */
@Entity('pos_school_quiz_questions')
@Index('uq_pos_school_quiz_questions_position', ['resourceId', 'position'], {
  unique: true,
})
export class SchoolQuizQuestion {
  @PrimaryGeneratedColumn('increment', { type: 'bigint' })
  id!: number;

  /** The item bank (pos_school_curriculum_resources.id) it belongs to. */
  @Column({ type: 'bigint' })
  resourceId!: number;

  /** 1-based, the order the bank lists it in. */
  @Column({ type: 'int' })
  position!: number;

  @Column({ type: 'text' })
  prompt!: string;

  @Column({ type: 'jsonb' })
  options!: string[];

  @Column({ type: 'int', nullable: true })
  correctIndex!: number | null;

  /** The Google Form item this came from, to match its answer key later. */
  @Column({ type: 'varchar', length: 40, nullable: true })
  sourceItemId!: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt!: Date;
}
