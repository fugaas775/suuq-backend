import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

/** pg hands numeric back as a string; the board reads a number. */
const numericTransformer = {
  to: (v: number | null | undefined) => (v == null ? null : v),
  from: (v: string | null) => (v == null ? null : Number(v)),
};

/**
 * A distribution plan: a store (one branch) sending fixed quantities of its
 * titles to a list of recipients that are not branches themselves — a
 * regional main store sending textbooks to districts and city
 * administrations. Nothing is sold; the plan is the entitlement.
 */
@Entity('distribution_plans')
@Index('uq_distribution_plans_branch_name', ['branchId', 'name'], {
  unique: true,
})
export class DistributionPlan {
  @PrimaryGeneratedColumn()
  id!: number;

  /** The store the books leave from. */
  @Column({ type: 'int' })
  branchId!: number;

  @Column({ type: 'varchar', length: 160 })
  name!: string;

  @Column({ type: 'text', nullable: true })
  description?: string | null;

  @Column({ type: 'int', nullable: true })
  createdByUserId?: number | null;

  @CreateDateColumn()
  createdAt!: Date;

  @UpdateDateColumn()
  updatedAt!: Date;
}

/**
 * Who receives under a plan — a district, a city administration, a boarding
 * school. Deliberately not a branch: a recipient has no login and no shelf of
 * its own. `branchId` is left for the day one of them is given an account.
 */
@Entity('distribution_recipients')
@Index('uq_distribution_recipients_plan_name', ['planId', 'name'], {
  unique: true,
})
@Index('idx_distribution_recipients_plan_group', [
  'planId',
  'groupName',
  'zone',
])
export class DistributionRecipient {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column({ type: 'int' })
  planId!: number;

  /** The plan's own S/N — the order the loading lists are read in. */
  @Column({ type: 'int' })
  serialNo!: number;

  @Column({ type: 'varchar', length: 160 })
  name!: string;

  /** Transport group — the lorries leave in groups. */
  @Column({ type: 'varchar', length: 64 })
  groupName!: string;

  @Column({ type: 'varchar', length: 96 })
  zone!: string;

  @Column({ type: 'varchar', length: 160, nullable: true })
  category?: string | null;

  @Column({
    type: 'numeric',
    precision: 10,
    scale: 2,
    nullable: true,
    transformer: numericTransformer,
  })
  schoolCount?: number | null;

  @Column({ type: 'varchar', length: 160, nullable: true })
  contactName?: string | null;

  @Column({ type: 'varchar', length: 32, nullable: true })
  contactPhone?: string | null;

  @Column({ type: 'int', nullable: true })
  branchId?: number | null;

  @CreateDateColumn()
  createdAt!: Date;

  @UpdateDateColumn()
  updatedAt!: Date;
}

/** A title on the plan, and where it sits in the plan's column order. */
@Entity('distribution_plan_titles')
@Index('uq_distribution_plan_titles_plan_product', ['planId', 'productId'], {
  unique: true,
})
export class DistributionPlanTitle {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column({ type: 'int' })
  planId!: number;

  @Column({ type: 'int' })
  productId!: number;

  @Column({ type: 'varchar', length: 96 })
  subject!: string;

  @Column({ type: 'varchar', length: 16 })
  grade!: string;

  @Column({ type: 'int', default: 0 })
  sortOrder!: number;

  /** Copies the plan means to keep in the store. Shown, not enforced. */
  @Column({ type: 'int', default: 0 })
  reserveQuantity!: number;
}

/** How many copies of one title one recipient is owed. */
@Entity('distribution_plan_lines')
@Index(
  'uq_distribution_plan_lines_recipient_product',
  ['recipientId', 'productId'],
  {
    unique: true,
  },
)
@Index('idx_distribution_plan_lines_plan', ['planId'])
export class DistributionPlanLine {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column({ type: 'int' })
  planId!: number;

  @Column({ type: 'int' })
  recipientId!: number;

  @Column({ type: 'int' })
  productId!: number;

  @Column({ type: 'int' })
  plannedQuantity!: number;
}
