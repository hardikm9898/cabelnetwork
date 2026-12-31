import { Controller, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import {
  createInternetPlansRequest,
  CreateInternetPlansRequest,
  listInternetQuery,
  ListInternetQuery,
  reason,
  sellInternetRequest,
  SellInternetRequest,
  stopInternetRequest,
  StopInternetRequest,
  updateInternetPlanRequest,
  UpdateInternetPlanRequest,
  updateInternetRequest,
  UpdateInternetRequest,
} from '@cablenet/contracts';
import { AnyAuthenticated, CurrentUser, RequirePermissions } from '../../common/decorators';
import { Idempotent } from '../../common/idempotency';
import type { AuthUser } from '../../common/request-context';
import { ZodBody, ZodQuery } from '../../common/zod';
import { InternetService } from './internet.service';

const reasonBody = z.object({ reason });

@ApiTags('internet')
@ApiBearerAuth()
@Controller()
export class InternetController {
  constructor(private readonly internet: InternetService) {}

  // --- price list ---

  /** The price list (agents: only the plans that can be sold). */
  @RequirePermissions('internet:sell')
  @Get('internet/plans')
  plans(@CurrentUser() user: AuthUser) {
    return this.internet.plans(user);
  }

  @RequirePermissions('billing:manage')
  @Post('internet/plans')
  createPlans(@CurrentUser() user: AuthUser, @ZodBody(createInternetPlansRequest) body: CreateInternetPlansRequest) {
    return this.internet.createPlans(body, user);
  }

  @RequirePermissions('billing:manage')
  @Patch('internet/plans/:id')
  updatePlan(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @ZodBody(updateInternetPlanRequest) body: UpdateInternetPlanRequest) {
    return this.internet.updatePlan(id, body, user);
  }

  @RequirePermissions('billing:manage')
  @Post('internet/plans/:id/delete')
  @HttpCode(200)
  deletePlan(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @ZodBody(reasonBody) body: z.infer<typeof reasonBody>) {
    return this.internet.deletePlan(id, body.reason, user);
  }

  // --- plans sold ---

  @RequirePermissions('billing:read')
  @Get('internet/subscriptions')
  list(@ZodQuery(listInternetQuery) q: ListInternetQuery) {
    return this.internet.list(q);
  }

  /** The customer's internet plans, newest first (agents: their own customers). */
  @AnyAuthenticated()
  @Get('customers/:customerId/internet')
  forCustomer(@CurrentUser() user: AuthUser, @Param('customerId', ParseUUIDPipe) id: string) {
    return this.internet.forCustomer(id, user);
  }

  @RequirePermissions('internet:sell')
  @Idempotent()
  @Post('customers/:customerId/internet')
  sell(@CurrentUser() user: AuthUser, @Param('customerId', ParseUUIDPipe) id: string, @ZodBody(sellInternetRequest) body: SellInternetRequest) {
    return this.internet.sell(id, body, user);
  }

  @RequirePermissions('internet:sell')
  @Idempotent()
  @Post('internet/subscriptions/:id/edit')
  @HttpCode(200)
  update(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @ZodBody(updateInternetRequest) body: UpdateInternetRequest) {
    return this.internet.update(id, body, user);
  }

  @RequirePermissions('billing:manage')
  @Post('internet/subscriptions/:id/stop')
  @HttpCode(200)
  stop(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @ZodBody(stopInternetRequest) body: StopInternetRequest) {
    return this.internet.stop(id, body, user);
  }

  @RequirePermissions('billing:manage')
  @Idempotent()
  @Post('internet/subscriptions/:id/delete')
  @HttpCode(200)
  cancel(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @ZodBody(reasonBody) body: z.infer<typeof reasonBody>) {
    return this.internet.cancel(id, body.reason, user);
  }
}
