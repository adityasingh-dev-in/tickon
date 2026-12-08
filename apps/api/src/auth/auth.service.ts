import {
  BadRequestException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { RegisterDto, ResetPasswordDto, SendOtpDto, VerifyOtpDto, type LoginDto, type SafeUser } from '@tickon/types';
import * as bcrypt from 'bcryptjs';
import { PrismaService } from '../prisma/prisma.service.js';
import { JwtPayload } from './jwt.strategy.js';
import { randomBytes, createHash, randomInt } from 'crypto';
import { MailService } from '../mail/mail.service.js';

@Injectable()
export class AuthService {
  constructor(
    private prisma: PrismaService,
    private jwtService: JwtService,
    private mailService: MailService
  ) { }

  async createUser({ email, password, name }: RegisterDto) {
    const existing = await this.prisma.user.findUnique({
      where: { email },
    });

    if (existing) {
      throw new BadRequestException('Email already exists');
    }

    const hashedPassword = await bcrypt.hash(password, 12);

    const user = await this.prisma.user.create({
      data: {
        email,
        passwordHash: hashedPassword,
        name,
      },
      select: {
        id: true,
        email: true,
        name: true,
        avatarUrl: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    const { accessToken, refreshToken } = await this.generateToken(
      user.id,
      user.email,
    );

    return { ...user, accessToken, refreshToken };
  }

  async login({ email, password }: LoginDto) {
    const existing = await this.prisma.user.findUnique({
      where: { email },
    });

    if (!existing) {
      throw new UnauthorizedException('Invalid credentials');
    }

    const passwordMatched = await bcrypt.compare(
      password,
      existing.passwordHash,
    );

    if (!passwordMatched) {
      throw new UnauthorizedException('Invalid credentials');
    }
    const { passwordHash, ...safeUser } = existing;
    const { accessToken, refreshToken } = await this.generateToken(
      safeUser.id,
      safeUser.email,
    );
    return { safeUser, accessToken, refreshToken };
  }

  async refreshTokens(refreshToken: string) {
    const tokenHash = createHash('sha256').update(refreshToken).digest('hex');

    const storedToken = await this.prisma.refreshToken.findUnique({
      where: { tokenHash },
      include: { user: true },
    });

    if (!storedToken) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    // Already revoked?
    if (storedToken.revokedAt) {
      const graceMs = 10 * 1000;
      const timeSinceRotation =
        Date.now() -
        new Date(storedToken.rotatedAt ?? storedToken.revokedAt).getTime();

      if (timeSinceRotation > graceMs) {
        await this.revokeTokenFamily(storedToken.familyId);
        throw new UnauthorizedException('Token reuse detected');
      }
      throw new UnauthorizedException('Token already used');
    }

    // Expired?
    if (new Date() > storedToken.expiresAt) {
      throw new UnauthorizedException('Refresh token expired');
    }

    // User deleted?
    if (!storedToken.user) {
      throw new UnauthorizedException('User not found');
    }

    // Rotate
    await this.prisma.refreshToken.update({
      where: { id: storedToken.id },
      data: { revokedAt: new Date(), rotatedAt: new Date() },
    });

    const { passwordHash, ...user } = storedToken.user;

    const accessToken = await this.jwtService.signAsync({
      sub: user.id,
      email: user.email,
    });

    const newRefreshToken = randomBytes(32).toString('hex');
    const newTokenHash = createHash('sha256')
      .update(newRefreshToken)
      .digest('hex');

    await this.prisma.refreshToken.create({
      data: {
        tokenHash: newTokenHash,
        familyId: storedToken.familyId,
        userId: user.id,
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      },
    });

    return { accessToken, refreshToken: newRefreshToken, user };
  }

  async logout(refreshToken: string) {
    const tokenHash = createHash('sha256').update(refreshToken).digest('hex');

    const storedToken = await this.prisma.refreshToken.findUnique({
      where: { tokenHash },
    });

    if (storedToken) {
      await this.revokeTokenFamily(storedToken.familyId);
    }
  }

  async getMe(userId: string): Promise<SafeUser> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        name: true,
        avatarUrl: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    if (!user) {
      throw new UnauthorizedException('User not found');
    }

    return user;
  }

  async sendOtp({ email }: SendOtpDto) {
    // Prevent spamming: Check if an active OTP was created in the last 60 seconds
    const recentOtp = await this.prisma.emailOtp.findFirst({
      where: {
        email,
        createdAt: { gte: new Date(Date.now() - 60 * 1000) },
      },
    });

    if (recentOtp) {
      throw new BadRequestException('Please wait 60 seconds before requesting a new code.');
    }

    // Generate 6-digit numeric code & hash
    const code = randomInt(100000, 999999).toString();
    const codeHash = createHash('sha256').update(code).digest('hex');

    // Invalidate any older OTPs for this email
    await this.prisma.emailOtp.deleteMany({
      where: { email },
    });

    // Store new OTP valid for 10 minutes
    await this.prisma.emailOtp.create({
      data: {
        email,
        codeHash,
        expiresAt: new Date(Date.now() + 10 * 60 * 1000),
      },
    });

    // Send email through Google SMTP
    await this.mailService.sendOtpEmail(email, code);
    return { message: 'Verification code sent successfully' };
  }

  async verifyOtp({ email, code }: VerifyOtpDto) {
    const otpRecord = await this.prisma.emailOtp.findFirst({
      where: {
        email,
        expiresAt: { gt: new Date() },
      },
    });

    if (!otpRecord) {
      throw new UnauthorizedException('Code expired or invalid');
    }

    // Guard against brute force attacks (max 5 attempts)
    if (otpRecord.attempts >= 5) {
      await this.prisma.emailOtp.delete({ where: { id: otpRecord.id } });
      throw new UnauthorizedException('Too many failed attempts. Please request a new code.');
    }

    const inputHash = createHash('sha256').update(code).digest('hex');
    if (inputHash !== otpRecord.codeHash) {
      await this.prisma.emailOtp.update({
        where: { id: otpRecord.id },
        data: { attempts: { increment: 1 } },
      });
      throw new UnauthorizedException('Invalid verification code');
    }

    // OTP verified successfully: clean up record
    await this.prisma.emailOtp.delete({ where: { id: otpRecord.id } });

    const user = await this.prisma.user.findUnique({ where: { email } });

    if (!user) {
      throw new UnauthorizedException('User not found');
    }

    const resetToken = await this.jwtService.signAsync(
      { sub: user.id, purpose: 'password-reset' },
      { expiresIn: '10m' },
    );

    return { message: 'OTP verified successfully', resetToken };
  }

  async resetPassword({ resetToken, newPassword }: ResetPasswordDto) {
    let payload: { sub: string; purpose?: string };
    try {
      payload = await this.jwtService.verifyAsync<{
        sub: string;
        purpose?: string;
      }>(resetToken);
    } catch {
      throw new UnauthorizedException('Invalid or expired reset token');
    }

    if (payload.purpose !== 'password-reset') {
      throw new UnauthorizedException('Invalid reset token');
    }

    const hashedPassword = await bcrypt.hash(newPassword, 12);
    await this.prisma.user.update({
      where: { id: payload.sub },
      data: { passwordHash: hashedPassword },
    });

    return { message: 'Password updated successfully' };
  }


  async revokeTokenFamily(familyId: string) {
    await this.prisma.refreshToken.updateMany({
      where: { familyId },
      data: { revokedAt: new Date() },
    });
  }

  async generateToken(userId: string, email: string) {
    const payload: JwtPayload = { sub: userId, email };

    const [accessToken, refreshToken] = await Promise.all([
      this.jwtService.signAsync(payload),
      randomBytes(32).toString('hex'),
    ]);

    const refreshHash = createHash('sha256').update(refreshToken).digest('hex');

    await this.prisma.refreshToken.create({
      data: {
        tokenHash: refreshHash,
        familyId: randomBytes(16).toString('hex'),
        userId,
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      },
    });

    return { accessToken, refreshToken };
  }
}
