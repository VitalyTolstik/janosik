import { IsString, Matches } from "class-validator";
import { LoginDto } from "./login.dto";

export class ConfirmRegistrationDto extends LoginDto {
  @IsString()
  @Matches(/^\d{6}$/, { message: "code must be 6 digits" })
  code!: string;
}
