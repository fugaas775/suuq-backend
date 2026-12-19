import { Column, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';

/**
 * One row per day (East Africa Time): how many weekly lesson-plan PDFs
 * teachers made with the free maker at pos.suuq-s.com/lesson-plans.
 *
 * Counters only. No plan, no name, no school and no phone id is kept — the
 * owner asked for the number of teachers helped without carrying their
 * documents (2026-12-17). The table grows by one small row a day.
 */
@Entity('lesson_plan_download_days')
export class LessonPlanDownloadDay {
  @PrimaryColumn({ type: 'date' })
  day!: string;

  /** Visits that made at least one PDF. */
  @Column({ type: 'int', default: 0 })
  downloads!: number;

  /** Of those, phones making their first PDF ever: a teacher counted once. */
  @Column({ type: 'int', default: 0 })
  newTeachers!: number;

  /** Of the downloads, those planned in English where public schools teach in Somali. */
  @Column({ type: 'int', default: 0 })
  english!: number;

  /** Lessons in those PDFs. */
  @Column({ type: 'int', default: 0 })
  lessons!: number;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt!: Date;
}
