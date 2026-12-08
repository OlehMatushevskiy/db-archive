import {
  ArgumentsHost,
  Catch,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import type { Response } from 'express';

const UNREACHABLE = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ECONNRESET',
]);

interface DriverError {
  code?: string;
  sqlState?: string;
  sqlMessage?: string;
  message?: string;
  fatal?: boolean;
}

// Errors raised by a target database (pg / mysql2) become 4xx responses with the
// database's own message, so the panel can show why an archiving call failed.
@Catch()
export class DatabaseErrorFilter extends BaseExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    if (
      exception instanceof HttpException ||
      typeof exception !== 'object' ||
      exception === null
    ) {
      return super.catch(exception, host);
    }

    const err = exception as DriverError;
    const res = host.switchToHttp().getResponse<Response>();

    if (err.code && UNREACHABLE.has(err.code)) {
      return res.status(HttpStatus.BAD_GATEWAY).json({
        statusCode: HttpStatus.BAD_GATEWAY,
        message: `Cannot reach the database (${err.code})`,
      });
    }

    // mysql2 marks handshake/authentication failures as fatal.
    if (err.fatal === true && !err.sqlState) {
      return res.status(HttpStatus.BAD_GATEWAY).json({
        statusCode: HttpStatus.BAD_GATEWAY,
        message: `Cannot connect to the database: ${err.message}`,
      });
    }

    const sqlState =
      err.sqlState ??
      (err.code && /^[0-9A-Z]{5}$/.test(err.code) ? err.code : undefined);
    if (sqlState) {
      const status =
        sqlState === '23505'
          ? HttpStatus.CONFLICT
          : HttpStatus.UNPROCESSABLE_ENTITY;
      return res.status(status).json({
        statusCode: status,
        message: err.sqlMessage ?? err.message,
        sqlState,
      });
    }

    return super.catch(exception, host);
  }
}
