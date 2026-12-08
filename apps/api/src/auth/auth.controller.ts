import {
  Body,
  Controller,
  Get,
  Post,
  Req,
  UnauthorizedException,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import type { Request } from 'express';
import { AuthService } from './auth.service.js';
import { LoginUserDto } from './dto/login.dto.js';
import { CreateUserDto } from './dto/register.dto.js';
import { AuthInterceptor } from './auth.interceptor.js';
import { JwtAuthGuard } from './guards/jwt-auth.guard.js';
import { SendEmailOtpDto } from './dto/send-otp.dto.js';
import { VerifyEmailOtpDto } from './dto/verify-otp.dto.js';
import { ResetPasswordDto } from './dto/reset-password.dto.js';
import { Throttle } from '@nestjs/throttler';

@Controller('auth')
@UseInterceptors(AuthInterceptor)
export class AuthController {
  constructor(private authService: AuthService) {}

  @Post('register')
  @Throttle({ default: { limit: 3, ttl: 60000 } }) // 3/min
  register(@Body() payload: CreateUserDto) {
    return this.authService.createUser(payload);
  }

  @Post('login')
  @Throttle({ default: { limit: 5, ttl: 60000 } }) // 5/min
  login(@Body() payload: LoginUserDto) {
    return this.authService.login(payload);
  }

  @Post('refresh')
  @Throttle({ default: { limit: 20, ttl: 60000 } }) // 20/min
  refresh(@Req() req: Request) {
    const refreshToken = req.cookies?.['refreshToken'];
    if (!refreshToken) {
      throw new UnauthorizedException('No refresh token');
    }
    return this.authService.refreshTokens(refreshToken);
  }

  @Post('logout')
  async logout(@Req() req: Request) {
    const refreshToken = req.cookies?.['refreshToken'];

    if (refreshToken) {
      await this.authService.logout(refreshToken);
    }

    // AuthInterceptor will clear cookies automatically
    return { message: 'Logged out' };
  }

  @Get('me')
  @UseGuards(JwtAuthGuard)
  me(@Req() req: Request & { user: { id: string } }) {
    return this.authService.getMe(req.user.id);
  }

  @Post('otp/send')
  @Throttle({ default: { limit: 3, ttl: 60000 } }) // 3/min
  sendOtp(@Body() dto: SendEmailOtpDto) {
    return this.authService.sendOtp(dto);
  }

  @Post('otp/verify')
  @Throttle({ default: { limit: 5, ttl: 60000 } }) // 5/min
  verifyOtp(@Body() dto: VerifyEmailOtpDto) {
    return this.authService.verifyOtp(dto);
  }

  @Post('reset-password')
  @Throttle({ default: { limit: 5, ttl: 60000 } }) // 5/min
  resetPassword(@Body() dto: ResetPasswordDto) {
    return this.authService.resetPassword(dto);
  }
}
