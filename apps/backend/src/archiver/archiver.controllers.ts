import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import {
  AgeBucketDto,
  AgeQueryDto,
  CapabilitiesDto,
  CreatePolicyDto,
  InstallResultDto,
  PolicyDto,
  PreviewDto,
  RunDto,
  RunRequestDto,
  RestoreResultDto,
  RunStartedDto,
  RunsQueryDto,
  ScheduleDto,
  SchedulerStatusDto,
  TableInfoDto,
  UpdatePolicyDto,
} from './archiver.dto.js';
import { ArchiverService } from './archiver.service.js';

@ApiTags('archiver')
@Controller('connections/:connectionId')
export class InstallerController {
  constructor(private readonly archiver: ArchiverService) {}

  @Get('capabilities')
  @ApiOperation({
    summary:
      'What the database can do: scheduler, S3 export, installed package',
  })
  @ApiOkResponse({ type: CapabilitiesDto })
  capabilities(@Param('connectionId', ParseIntPipe) connectionId: number) {
    return this.archiver.capabilities(connectionId);
  }

  @Post('install')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Install or upgrade the in-database archiver package',
  })
  @ApiOkResponse({ type: InstallResultDto })
  install(@Param('connectionId', ParseIntPipe) connectionId: number) {
    return this.archiver.install(connectionId);
  }
}

@ApiTags('tables')
@Controller('connections/:connectionId/tables')
export class TablesController {
  constructor(private readonly archiver: ArchiverService) {}

  @Get()
  @ApiOperation({ summary: 'Tables with sizes, partitions and date columns' })
  @ApiOkResponse({ type: [TableInfoDto] })
  list(@Param('connectionId', ParseIntPipe) connectionId: number) {
    return this.archiver.tables(connectionId);
  }

  @Get(':table/age')
  @ApiOperation({ summary: 'Rows per month of a date column' })
  @ApiParam({ name: 'table', example: 'public.orders' })
  @ApiOkResponse({ type: [AgeBucketDto] })
  age(
    @Param('connectionId', ParseIntPipe) connectionId: number,
    @Param('table') table: string,
    @Query() query: AgeQueryDto,
  ) {
    return this.archiver.ageHistogram(connectionId, table, query.column);
  }
}

@ApiTags('policies')
@Controller('connections/:connectionId/policies')
export class PoliciesController {
  constructor(private readonly archiver: ArchiverService) {}

  @Get()
  @ApiOkResponse({ type: [PolicyDto] })
  list(@Param('connectionId', ParseIntPipe) connectionId: number) {
    return this.archiver.policies(connectionId);
  }

  @Post()
  @ApiCreatedResponse({ type: PolicyDto })
  create(
    @Param('connectionId', ParseIntPipe) connectionId: number,
    @Body() body: CreatePolicyDto,
  ) {
    return this.archiver.createPolicy(connectionId, body);
  }

  @Get(':policyId')
  @ApiOkResponse({ type: PolicyDto })
  get(
    @Param('connectionId', ParseIntPipe) connectionId: number,
    @Param('policyId', ParseIntPipe) policyId: number,
  ) {
    return this.archiver.policy(connectionId, policyId);
  }

  @Patch(':policyId')
  @ApiOkResponse({ type: PolicyDto })
  update(
    @Param('connectionId', ParseIntPipe) connectionId: number,
    @Param('policyId', ParseIntPipe) policyId: number,
    @Body() body: UpdatePolicyDto,
  ) {
    return this.archiver.updatePolicy(connectionId, policyId, body);
  }

  @Delete(':policyId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiNoContentResponse()
  remove(
    @Param('connectionId', ParseIntPipe) connectionId: number,
    @Param('policyId', ParseIntPipe) policyId: number,
  ) {
    return this.archiver.deletePolicy(connectionId, policyId);
  }

  @Post(':policyId/schedule')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Schedule the policy with the database scheduler (pg_cron / Event Scheduler)',
  })
  @ApiOkResponse({ type: PolicyDto })
  schedule(
    @Param('connectionId', ParseIntPipe) connectionId: number,
    @Param('policyId', ParseIntPipe) policyId: number,
    @Body() body: ScheduleDto,
  ) {
    return this.archiver.schedule(connectionId, policyId, body);
  }

  @Post(':policyId/unschedule')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ type: PolicyDto })
  unschedule(
    @Param('connectionId', ParseIntPipe) connectionId: number,
    @Param('policyId', ParseIntPipe) policyId: number,
  ) {
    return this.archiver.unschedule(connectionId, policyId);
  }

  @Get(':policyId/preview')
  @ApiOperation({ summary: 'Dry-run: what the policy would archive now' })
  @ApiOkResponse({ type: PreviewDto })
  preview(
    @Param('connectionId', ParseIntPipe) connectionId: number,
    @Param('policyId', ParseIntPipe) policyId: number,
  ) {
    return this.archiver.preview(connectionId, policyId);
  }

  @Post(':policyId/run')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({ summary: 'Start a run now; progress appears in the run log' })
  @ApiAcceptedResponse({ type: RunStartedDto })
  run(
    @Param('connectionId', ParseIntPipe) connectionId: number,
    @Param('policyId', ParseIntPipe) policyId: number,
    @Body() body: RunRequestDto,
  ) {
    return this.archiver.run(connectionId, policyId, body.maxBatches);
  }
}

@ApiTags('runs')
@Controller('connections/:connectionId')
export class RunsController {
  constructor(private readonly archiver: ArchiverService) {}

  @Get('runs')
  @ApiOperation({ summary: 'Run log written by the database itself' })
  @ApiOkResponse({ type: [RunDto] })
  runs(
    @Param('connectionId', ParseIntPipe) connectionId: number,
    @Query() query: RunsQueryDto,
  ) {
    return this.archiver.runs(connectionId, query.policyId, query.limit);
  }

  @Post('runs/:runId/restore')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Return the archived rows of one successful run to the source tables' })
  @ApiOkResponse({ type: RestoreResultDto })
  restore(
    @Param('connectionId', ParseIntPipe) connectionId: number,
    @Param('runId', ParseIntPipe) runId: number,
  ) {
    return this.archiver.restore(connectionId, runId);
  }

  @Get('scheduler')
  @ApiOperation({ summary: 'Jobs registered in pg_cron / the Event Scheduler' })
  @ApiOkResponse({ type: SchedulerStatusDto })
  scheduler(@Param('connectionId', ParseIntPipe) connectionId: number) {
    return this.archiver.scheduler(connectionId);
  }
}
