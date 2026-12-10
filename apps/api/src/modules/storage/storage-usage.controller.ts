import { Body, Controller, Get, HttpCode, Post } from '@nestjs/common';
import { StorageUsageService } from './storage-usage.service';

@Controller('storage')
export class StorageUsageController {
  constructor(private readonly storage: StorageUsageService) {}

  @Get('usage')
  usage() {
    return this.storage.usage(false);
  }

  @Post('usage/refresh')
  @HttpCode(200)
  refreshUsage() {
    return this.storage.usage(true);
  }

  @Post('delete')
  remove(@Body() body: { path?: string }) {
    return this.storage.remove(body?.path ?? '');
  }

  @Post('docker-prune')
  dockerPrune() {
    return this.storage.dockerPrune();
  }
}
