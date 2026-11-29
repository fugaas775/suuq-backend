import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

export type SchoolMarksReopenStatus = 'PENDING' | 'APPROVED' | 'DECLINED';

/**
 * A teacher asking the office to reopen a class's published term so they can
 * enter or correct a mark (owner 2026-11-29: "Add a 'Request a Reopen' button
 * where teachers can request to reopen to enter or update marks").
 *
 * One PENDING request per class and term: a second teacher asking joins the
 * one already waiting. It is APPROVED when the term is reopened (by this
 * request or not), DECLINED by a head with a note. Never deleted.
 */
@Entity('pos_school_marks_reopen_requests')
@Index('idx_pos_school_marks_reopen_branch_status', ['branchId', 'status'])
export class SchoolMarksReopenRequest {
  @PrimaryGeneratedColumn('increment', { type: 'bigint' })
  id!: number;

  @Column({ type: 'int' })
  branchId!: number;

  @Column({ type: 'varchar', length: 64 })
  classCode!: string;

  @Column({ type: 'varchar', length: 32 })
  term!: string;

  @Column({ type: 'varchar', length: 12, default: 'PENDING' })
  status!: SchoolMarksReopenStatus;

  /** Why: "Cabdulaahi sat the Maths paper late", "English typed out of 100". */
  @Column({ type: 'text', nullable: true })
  reason!: string | null;

  @Column({ type: 'int', nullable: true })
  requestedByUserId!: number | null;

  @Column({ type: 'varchar', length: 160, nullable: true })
  requestedByName!: string | null;

  @Column({ type: 'varchar', length: 160, nullable: true })
  decidedByName!: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  decidedAt!: Date | null;

  /** A head's word on a decline — read by the teacher who asked. */
  @Column({ type: 'text', nullable: true })
  decisionNote!: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt!: Date;
}
