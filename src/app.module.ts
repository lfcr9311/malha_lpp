import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AirportsService } from './airports/airports.service';
import { AnalysisController } from './analysis/analysis.controller';
import { AnalysisService } from './analysis/analysis.service';
import { HealthController } from './analysis/health.controller';
import { ApiKeyGuard } from './common/api-key.guard';
import { AppConfig } from './config/app-config';
import { NotamClient } from './notam/notam.client';
import { PdfReportService } from './report/pdf-report.service';
import { AccuWeatherEfasClient } from './weather/accuweather-efas.client';
import { TomorrowClient } from './weather/tomorrow.client';

@Module({
  imports: [ConfigModule.forRoot({ isGlobal: true })],
  controllers: [AnalysisController, HealthController],
  providers: [AppConfig, AirportsService, NotamClient, AccuWeatherEfasClient, TomorrowClient, AnalysisService, PdfReportService, ApiKeyGuard],
})
export class AppModule {}
