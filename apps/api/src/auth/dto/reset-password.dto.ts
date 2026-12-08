import type { ResetPasswordDto as IResetPasswordDto } from '@tickon/types';
import { IsNotEmpty, IsString, MinLength } from 'class-validator';

export class ResetPasswordDto implements IResetPasswordDto {
  @IsString({ message: 'Reset token must be a string' })
  @IsNotEmpty({ message: 'Reset token is required' })
  resetToken: string;

  @IsString({ message: 'Password must be a string' })
  @IsNotEmpty({ message: 'New password is required' })
  @MinLength(8, { message: 'Password must be at least 8 characters' })
  newPassword: string;
}
