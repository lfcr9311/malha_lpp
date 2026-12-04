import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  // a análise de uma malha de 30 dias pode levar minutos (runway-check em lotes + meteorologia)
  const port = Number(process.env.PORT ?? 3000);
  const server = await app.listen(port);
  server.setTimeout(15 * 60 * 1000);
  Logger.log(`API em http://localhost:${port}/api`, 'Bootstrap');
}
bootstrap();
