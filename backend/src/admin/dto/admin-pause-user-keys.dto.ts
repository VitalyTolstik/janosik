import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsInt,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from "class-validator";

export const MAX_ADMIN_KEY_PAUSE_TOKENS = 200;
const identifier = /^[A-Za-z0-9_-]{1,128}$/u;

export class AdminPauseUserKeysDto {
  @IsString()
  @Matches(identifier)
  userId!: string;

  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  expectedRevision!: number;

  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(MAX_ADMIN_KEY_PAUSE_TOKENS)
  @Matches(identifier, { each: true })
  expectedTokenIds!: string[];

  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(MAX_ADMIN_KEY_PAUSE_TOKENS)
  @Matches(identifier, { each: true })
  expectedUsableTokenIds!: string[];

  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(MAX_ADMIN_KEY_PAUSE_TOKENS)
  @Matches(identifier, { each: true })
  keepTokenIds!: string[];

  @IsString()
  @MaxLength(500)
  @Matches(/\S/u)
  reason!: string;
}
