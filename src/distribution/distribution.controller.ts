import {
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { PosBranchAccessGuard } from '../auth/pos-branch-access.guard';
import { RolesGuard } from '../auth/roles.guard';
import { UserRole } from '../auth/roles.enum';
import { Roles } from '../common/decorators/roles.decorator';
import { AuthenticatedRequest } from '../common/interfaces/authenticated-request.interface';
import { RequireRetailModules } from '../retail/decorators/require-retail-modules.decorator';
import { RetailBranchContext } from '../retail/decorators/retail-branch-context.decorator';
import { RetailModule as RetailOsModule } from '../retail/entities/tenant-module-entitlement.entity';
import { RetailModulesGuard } from '../retail/retail-modules.guard';
import {
  CancelConsignmentDto,
  DispatchConsignmentsDto,
  ReceiveConsignmentDto,
} from './dto/distribution.dto';
import { DistributionService } from './distribution.service';

/**
 * Distribution plans: a store sending planned quantities to recipients that
 * hold no account here. Every route names the store's branch in the path and
 * is checked against it, so a plan is only ever reachable by the people who
 * run that store — managers, since each of these moves stock.
 */
@ApiTags('Distribution')
@Controller('pos/v1/branches/:branchId/distribution')
@UseGuards(JwtAuthGuard, RolesGuard, RetailModulesGuard, PosBranchAccessGuard)
@Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.POS_MANAGER)
@RequireRetailModules(RetailOsModule.INVENTORY_CORE)
@RetailBranchContext('params.branchId')
export class DistributionController {
  constructor(private readonly svc: DistributionService) {}

  private actorId(req: AuthenticatedRequest): number | null {
    return Number((req.user as { id?: number })?.id) || null;
  }

  @Get('plans')
  plans(@Param('branchId', ParseIntPipe) branchId: number) {
    return this.svc.listPlans(branchId);
  }

  @Get('plans/:planId/board')
  board(
    @Param('branchId', ParseIntPipe) branchId: number,
    @Param('planId', ParseIntPipe) planId: number,
  ) {
    return this.svc.getBoard(branchId, planId);
  }

  @Get('plans/:planId/recipients/:recipientId')
  recipient(
    @Param('branchId', ParseIntPipe) branchId: number,
    @Param('planId', ParseIntPipe) planId: number,
    @Param('recipientId', ParseIntPipe) recipientId: number,
  ) {
    return this.svc.getRecipient(branchId, planId, recipientId);
  }

  @Post('plans/:planId/dispatch')
  dispatch(
    @Param('branchId', ParseIntPipe) branchId: number,
    @Param('planId', ParseIntPipe) planId: number,
    @Body() dto: DispatchConsignmentsDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.svc.dispatch(branchId, planId, dto, this.actorId(req));
  }

  @Get('consignments/:consignmentId')
  consignment(
    @Param('branchId', ParseIntPipe) branchId: number,
    @Param('consignmentId', ParseIntPipe) consignmentId: number,
  ) {
    return this.svc.getConsignment(branchId, consignmentId);
  }

  @Post('consignments/:consignmentId/receive')
  receive(
    @Param('branchId', ParseIntPipe) branchId: number,
    @Param('consignmentId', ParseIntPipe) consignmentId: number,
    @Body() dto: ReceiveConsignmentDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.svc.receive(branchId, consignmentId, dto, this.actorId(req));
  }

  @Post('consignments/:consignmentId/cancel')
  cancel(
    @Param('branchId', ParseIntPipe) branchId: number,
    @Param('consignmentId', ParseIntPipe) consignmentId: number,
    @Body() dto: CancelConsignmentDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.svc.cancel(
      branchId,
      consignmentId,
      dto.note,
      this.actorId(req),
    );
  }
}
