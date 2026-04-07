import { Injectable, Logger } from "@nestjs/common";

@Injectable()
export class JobProgressService {
  private readonly logger = new Logger(JobProgressService.name);

  report(jobId: string, message: string) {
    this.logger.log(`${jobId}: ${message}`);
  }
}
