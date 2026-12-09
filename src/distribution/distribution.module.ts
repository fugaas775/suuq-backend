import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { PosBranchAccessGuard } from '../auth/pos-branch-access.guard';
import { RolesGuard } from '../auth/roles.guard';
import { BranchesModule } from '../branches/branches.module';
import { RetailModule } from '../retail/retail.module';
import { DistributionController } from './distribution.controller';
import { DistributionService } from './distribution.service';
import {
  DistributionConsignment,
  DistributionConsignmentItem,
} from './entities/distribution-consignment.entity';
import {
  DistributionPlan,
  DistributionPlanLine,
  DistributionPlanTitle,
  DistributionRecipient,
} from './entities/distribution-plan.entity';

/**
 * Planned distribution out of a store to recipients that are not branches —
 * the regional main store sending textbooks to districts. The store itself is
 * an ordinary RETAIL branch; its shelf and ledger are the branch's own.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([
      DistributionPlan,
      DistributionRecipient,
      DistributionPlanTitle,
      DistributionPlanLine,
      DistributionConsignment,
      DistributionConsignmentItem,
    ]),
    RetailModule,
    BranchesModule,
  ],
  controllers: [DistributionController],
  providers: [DistributionService, PosBranchAccessGuard, RolesGuard],
  exports: [DistributionService],
})
export class DistributionModule {}
