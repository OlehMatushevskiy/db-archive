import { NestFactory } from '@nestjs/core';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { AppModule } from './app.module.js';
import { configureApp, createOpenApiDocument } from './app.setup.js';

// Writes the OpenAPI spec without starting the server or touching any database.
const out = resolve(process.argv[2] ?? 'openapi.json');
const app = await NestFactory.create(AppModule, { logger: false });
configureApp(app);
writeFileSync(out, `${JSON.stringify(createOpenApiDocument(app), null, 2)}\n`);
await app.close();
console.log(`OpenAPI spec written to ${out}`);
