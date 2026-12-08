import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  Min,
} from 'class-validator';
import { ENGINES, type Engine } from '../common/engine.js';

export class CreateConnectionDto {
  @ApiProperty({ example: 'Local PostgreSQL' })
  @IsString()
  @IsNotEmpty()
  name: string;

  @ApiProperty({ enum: ENGINES, example: 'postgres' })
  @IsIn(ENGINES)
  engine: Engine;

  @ApiProperty({ example: 'localhost' })
  @IsString()
  @IsNotEmpty()
  host: string;

  @ApiProperty({ example: 5432 })
  @IsInt()
  @Min(1)
  @Max(65535)
  port: number;

  @ApiProperty({ example: 'shop' })
  @IsString()
  @IsNotEmpty()
  database: string;

  @ApiProperty({ example: 'archiver' })
  @IsString()
  @IsNotEmpty()
  username: string;

  @ApiProperty({ writeOnly: true })
  @IsString()
  password: string;

  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  ssl?: boolean;
}

export class UpdateConnectionDto extends PartialType(CreateConnectionDto) {}

export class ConnectionDto {
  @ApiProperty() id: number;
  @ApiProperty() name: string;
  @ApiProperty({ enum: ENGINES }) engine: Engine;
  @ApiProperty() host: string;
  @ApiProperty() port: number;
  @ApiProperty() database: string;
  @ApiProperty() username: string;
  @ApiProperty() ssl: boolean;
  @ApiProperty() createdAt: Date;
}

export class ConnectionTestDto {
  @ApiProperty() ok: boolean;
  @ApiProperty({ example: '17.6' }) version: string;
  @ApiProperty({ example: 12 }) latencyMs: number;
}
