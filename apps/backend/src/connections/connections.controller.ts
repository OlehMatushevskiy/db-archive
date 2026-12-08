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
} from '@nestjs/common';
import {
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import {
  ConnectionDto,
  ConnectionTestDto,
  CreateConnectionDto,
  UpdateConnectionDto,
} from './connection.dto.js';
import { ConnectionsService } from './connections.service.js';

@ApiTags('connections')
@Controller('connections')
export class ConnectionsController {
  constructor(private readonly connections: ConnectionsService) {}

  @Get()
  @ApiOkResponse({ type: [ConnectionDto] })
  list() {
    return this.connections.list();
  }

  @Get(':id')
  @ApiOkResponse({ type: ConnectionDto })
  get(@Param('id', ParseIntPipe) id: number) {
    return this.connections.find(id);
  }

  @Post()
  @ApiCreatedResponse({ type: ConnectionDto })
  create(@Body() body: CreateConnectionDto) {
    return this.connections.create(body);
  }

  @Patch(':id')
  @ApiOkResponse({ type: ConnectionDto })
  update(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: UpdateConnectionDto,
  ) {
    return this.connections.update(id, body);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiNoContentResponse()
  remove(@Param('id', ParseIntPipe) id: number) {
    return this.connections.remove(id);
  }

  @Post(':id/test')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Connect and report the server version' })
  @ApiOkResponse({ type: ConnectionTestDto })
  test(@Param('id', ParseIntPipe) id: number) {
    return this.connections.test(id);
  }
}
