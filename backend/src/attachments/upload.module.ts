import { Module } from "@nestjs/common";
import { MulterModule } from "@nestjs/platform-express";
import { StorageService } from "./storage.service";

@Module({ providers: [StorageService], exports: [StorageService] })
class BlobStorageModule {}

/** Share one storage instance between Multer, card attachments and avatars. */
@Module({
  imports: [
    BlobStorageModule,
    MulterModule.registerAsync({
      imports: [BlobStorageModule],
      useExisting: StorageService,
    }),
  ],
  exports: [BlobStorageModule, MulterModule],
})
export class UploadModule {}
