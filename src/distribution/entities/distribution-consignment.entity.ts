import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  OneToMany,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

export enum DistributionConsignmentStatus {
  /** Left the store; the stock is already off the shelf. */
  DISPATCHED = 'DISPATCHED',
  /** The recipient signed for it; shortages and damage are on the lines. */
  RECEIVED = 'RECEIVED',
  /** Turned back before delivery; the stock went back on the shelf. */
  CANCELLED = 'CANCELLED',
}

/**
 * One delivery to one recipient — the dispatch note. Stock leaves the store
 * when it is created, because that is when the books leave the building.
 */
@Entity('distribution_consignments')
@Index('idx_distribution_consignments_plan_recipient', [
  'planId',
  'recipientId',
])
@Index('idx_distribution_consignments_plan_status', ['planId', 'status'])
export class DistributionConsignment {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column({ type: 'varchar', length: 64, unique: true })
  consignmentNumber!: string;

  @Column({ type: 'int' })
  planId!: number;

  @Column({ type: 'int' })
  recipientId!: number;

  @Column({ type: 'int' })
  branchId!: number;

  @Column({ type: 'varchar', length: 16 })
  status!: DistributionConsignmentStatus;

  @Column({ type: 'varchar', length: 32, nullable: true })
  vehiclePlate?: string | null;

  @Column({ type: 'varchar', length: 160, nullable: true })
  driverName?: string | null;

  @Column({ type: 'varchar', length: 32, nullable: true })
  driverPhone?: string | null;

  @Column({ type: 'text', nullable: true })
  note?: string | null;

  @Column({ type: 'int', nullable: true })
  dispatchedByUserId?: number | null;

  @Column({ type: 'timestamp' })
  dispatchedAt!: Date;

  /** The officer who signed the delivery note at the far end. */
  @Column({ type: 'varchar', length: 160, nullable: true })
  receivedByName?: string | null;

  @Column({ type: 'text', nullable: true })
  receiptNote?: string | null;

  @Column({ type: 'int', nullable: true })
  receivedByUserId?: number | null;

  @Column({ type: 'timestamp', nullable: true })
  receivedAt?: Date | null;

  @Column({ type: 'int', nullable: true })
  cancelledByUserId?: number | null;

  @Column({ type: 'timestamp', nullable: true })
  cancelledAt?: Date | null;

  @OneToMany(() => DistributionConsignmentItem, (item) => item.consignment, {
    cascade: true,
  })
  items!: DistributionConsignmentItem[];

  @CreateDateColumn()
  createdAt!: Date;

  @UpdateDateColumn()
  updatedAt!: Date;
}

@Entity('distribution_consignment_items')
@Index('uq_distribution_consignment_items', ['consignmentId', 'productId'], {
  unique: true,
})
export class DistributionConsignmentItem {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column({ type: 'int' })
  consignmentId!: number;

  @ManyToOne(() => DistributionConsignment, (c) => c.items, {
    onDelete: 'CASCADE',
  })
  @JoinColumn({ name: 'consignmentId' })
  consignment!: DistributionConsignment;

  @Column({ type: 'int' })
  productId!: number;

  /** Copies loaded. */
  @Column({ type: 'int' })
  quantity!: number;

  /** Copies that never arrived. */
  @Column({ type: 'int', default: 0 })
  shortQuantity!: number;

  /** Copies that arrived unusable. */
  @Column({ type: 'int', default: 0 })
  damagedQuantity!: number;
}
