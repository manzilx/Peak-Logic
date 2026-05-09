import { Module } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";

import { AuthGuard } from "./common/guards/auth.guard";
import { RolesGuard } from "./common/guards/roles.guard";
import { OrgScopeGuard } from "./common/guards/org-scope.guard";

import { ActivitiesModule } from "./modules/activities/activities.module";
import { BaselinesModule } from "./modules/baselines/baselines.module";
import { BuildFromTemplateModule } from "./modules/build-from-template/build-from-template.module";
import { CalendarsModule } from "./modules/calendars/calendars.module";
import { ComputeJobsModule } from "./modules/compute-jobs/compute-jobs.module";
import { CpmModule } from "./modules/cpm/cpm.module";
import { DelayEventsModule } from "./modules/delay-events/delay-events.module";
import { DependenciesModule } from "./modules/dependencies/dependencies.module";
import { ExportsModule } from "./modules/exports/exports.module";
import { HealthModule } from "./modules/health/health.module";
import { ImportsModule } from "./modules/imports/imports.module";
import { ProjectsModule } from "./modules/projects/projects.module";
import { ResourcesModule } from "./modules/resources/resources.module";
import { ScheduleQualityModule } from "./modules/schedule-quality/schedule-quality.module";
import { WbsModule } from "./modules/wbs/wbs.module";

@Module({
  imports: [
    HealthModule,
    ProjectsModule,
    ComputeJobsModule,
    CalendarsModule,
    WbsModule,
    ActivitiesModule,
    DependenciesModule,
    ResourcesModule,
    BaselinesModule,
    BuildFromTemplateModule,
    CpmModule,
    DelayEventsModule,
    ImportsModule,
    ExportsModule,
    ScheduleQualityModule
  ],
  providers: [
    // Guards execute in order: Auth → Roles → OrgScope
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
    { provide: APP_GUARD, useClass: OrgScopeGuard }
  ]
})
export class AppModule {}
