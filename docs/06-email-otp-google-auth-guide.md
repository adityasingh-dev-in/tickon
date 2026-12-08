# Guide: Free Email OTP Authentication Service via Google SMTP

This guide provides a complete, architectural and implementation plan for integrating a **100% free Email OTP (One-Time Password)** authentication service into Tickon using Google's SMTP service and App Passwords.

---

## 1. How It Works (100% Free)

Instead of relying on paid transactional email providers (SendGrid, Resend, AWS SES) or paid SMS APIs:
- We utilize standard **Gmail SMTP** (`smtp.gmail.com`) authenticated with a **Google App Password**.
- **Free Quota:** Google allows sending up to **500 emails/day** for regular `@gmail.com` accounts (and up to 2,000 emails/day for Google Workspace accounts).
- **Transport:** Delivered cleanly using `nodemailer` in the NestJS backend (`apps/api`).

---

## 2. Google Account Setup & Configuration

Before writing code, generate an App Password from your Google Account:

1. **Enable 2-Step Verification:**
   - Navigate to [Google Account Security](https://myaccount.google.com/security).
   - Ensure **2-Step Verification** is turned ON.
2. **Generate an App Password:**
   - In Google Account settings, search for **App passwords**.
   - Under *App name*, input `Tickon API` and click **Create**.
   - Copy the generated 16-character password (e.g. `abcd efgh ijkl mnop`).
3. **Environment Variables:**
   Add these variables to `apps/api/.env` (and sample values in `apps/api/.env.example`):
   ```env
   # Google Gmail SMTP Configuration
   MAIL_HOST="smtp.gmail.com"
   MAIL_PORT=465
   MAIL_SECURE=true
   MAIL_USER="your-email@gmail.com"
   MAIL_PASS="your-16-char-app-password"
   MAIL_FROM="Tickon <your-email@gmail.com>"
   ```

---

## 3. Database Schema Design (`schema.prisma`)

Add an `EmailOtp` entity to store hashed OTP codes along with expiration timestamps and anti-brute-force counters:

```prisma
// apps/api/prisma/schema.prisma

enum OtpPurpose {
  REGISTRATION
  LOGIN
  PASSWORD_RESET
}

model EmailOtp {
  id        String      @id @default(cuid())
  email     String
  codeHash  String      // Store SHA-256 hash of the code, never plain-text
  purpose   OtpPurpose  @default(LOGIN)
  attempts  Int         @default(0) // Rate limiting/brute force safeguard
  expiresAt DateTime
  createdAt DateTime    @default(now())

  @@index([email, purpose])
}
```

*Apply migration via:*
```bash
pnpm --filter api exec prisma migrate dev --name add_email_otp
```

---

## 4. Shared Types Contracts (`packages/types`)

Update data contracts to maintain full end-to-end type safety between frontend and backend:

### A. Add OTP Enum (`packages/types/src/enums/otp.enum.ts`)
```ts
export enum OtpPurpose {
  REGISTRATION = 'REGISTRATION',
  LOGIN = 'LOGIN',
  PASSWORD_RESET = 'PASSWORD_RESET',
}
```

### B. Add Request DTOs (`packages/types/src/api/auth.ts`)
```ts
export interface SendOtpDto {
  email: string;
  purpose: OtpPurpose;
}

export interface VerifyOtpDto {
  email: string;
  code: string;
  purpose: OtpPurpose;
}
```

Export these types from `packages/types/src/index.ts`.

---

## 5. Backend Implementation Plan (`apps/api`)

### A. Install Dependencies
Run in workspace root:
```bash
pnpm --filter api add nodemailer
pnpm --filter api add -D @types/nodemailer
```

### B. Create Mail Module (`apps/api/src/mail/`)
Create `mail.service.ts` to handle SMTP connections and HTML email templating:

```typescript
// apps/api/src/mail/mail.service.ts
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';

@Injectable()
export class MailService {
  private transporter: nodemailer.Transporter;
  private readonly logger = new Logger(MailService.name);

  constructor(private configService: ConfigService) {
    this.transporter = nodemailer.createTransport({
      host: this.configService.get<string>('MAIL_HOST', 'smtp.gmail.com'),
      port: Number(this.configService.get('MAIL_PORT', 465)),
      secure: this.configService.get<string>('MAIL_SECURE') === 'true',
      auth: {
        user: this.configService.get<string>('MAIL_USER'),
        pass: this.configService.get<string>('MAIL_PASS'),
      },
    });
  }

  async sendOtpEmail(to: string, otp: string, purpose: string): Promise<void> {
    const from = this.configService.get<string>('MAIL_FROM');
    const html = `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 32px 24px; border: 1px solid #e2e8f0; border-radius: 12px; background-color: #ffffff;">
        <h2 style="color: #0f172a; font-size: 20px; font-weight: 600; margin-top: 0;">Tickon Verification Code</h2>
        <p style="color: #475569; font-size: 14px; line-height: 20px;">Use the verification code below to complete your ${purpose.toLowerCase().replace('_', ' ')}:</p>
        <div style="text-align: center; margin: 28px 0;">
          <span style="font-size: 32px; font-weight: 700; letter-spacing: 8px; color: #2563eb; background-color: #eff6ff; padding: 12px 24px; border-radius: 8px; display: inline-block;">
            ${otp}
          </span>
        </div>
        <p style="color: #64748b; font-size: 12px; line-height: 18px; margin-bottom: 0;">This code is valid for 10 minutes. If you did not request this verification, you can safely ignore this email.</p>
      </div>
    `;

    await this.transporter.sendMail({
      from,
      to,
      subject: `Tickon - Your Verification Code: ${otp}`,
      html,
    });
  }
}
```

### C. Extend `AuthService` (`apps/api/src/auth/auth.service.ts`)
Implement OTP creation, rate limiting, and verification logic:

```typescript
import { randomInt, createHash } from 'crypto';
import { BadRequestException, UnauthorizedException } from '@nestjs/common';

// 1. Send OTP
async sendOtp({ email, purpose }: SendOtpDto) {
  // Prevent spamming: Check if an active OTP was created in the last 60 seconds
  const recentOtp = await this.prisma.emailOtp.findFirst({
    where: {
      email,
      purpose,
      createdAt: { gte: new Date(Date.now() - 60 * 1000) },
    },
  });

  if (recentOtp) {
    throw new BadRequestException('Please wait 60 seconds before requesting a new code.');
  }

  // Generate 6-digit numeric code & hash
  const code = randomInt(100000, 999999).toString();
  const codeHash = createHash('sha256').update(code).digest('hex');

  // Invalidate any older OTPs for this email & purpose
  await this.prisma.emailOtp.deleteMany({
    where: { email, purpose },
  });

  // Store new OTP valid for 10 minutes
  await this.prisma.emailOtp.create({
    data: {
      email,
      codeHash,
      purpose,
      expiresAt: new Date(Date.now() + 10 * 60 * 1000),
    },
  });

  // Send email through Google SMTP
  await this.mailService.sendOtpEmail(email, code, purpose);
  return { message: 'Verification code sent successfully' };
}

// 2. Verify OTP
async verifyOtp({ email, code, purpose }: VerifyOtpDto) {
  const otpRecord = await this.prisma.emailOtp.findFirst({
    where: {
      email,
      purpose,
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

  // Handle User Login or Registration
  let user = await this.prisma.user.findUnique({ where: { email } });
  if (!user && purpose === OtpPurpose.LOGIN) {
    // Optionally create user on first OTP login
    user = await this.prisma.user.create({
      data: {
        email,
        name: email.split('@')[0],
        passwordHash: '', // or a random salt if passwordless
      },
    });
  }

  if (!user) {
    throw new UnauthorizedException('User not found');
  }

  const { accessToken, refreshToken } = await this.generateToken(user.id, user.email);
  const { passwordHash, ...safeUser } = user;
  return { user: safeUser, accessToken, refreshToken };
}
```

### D. Expose Controller Endpoints (`apps/api/src/auth/auth.controller.ts`)
Add throttled endpoints to prevent automated abuse:

```typescript
@Post('otp/send')
@Throttle({ default: { limit: 3, ttl: 60000 } }) // 3 requests per minute
async sendOtp(@Body() dto: SendOtpDto) {
  return this.authService.sendOtp(dto);
}

@Post('otp/verify')
@Throttle({ default: { limit: 5, ttl: 60000 } }) // 5 requests per minute
async verifyOtp(@Body() dto: VerifyOtpDto) {
  return this.authService.verifyOtp(dto);
}
```

---

## 6. Frontend Integration (`apps/client`)

1. **UI Flow:**
   - Form 1: User inputs email -> clicks **Send Code**. Calls `POST /api/auth/otp/send`.
   - Form 2: Displays a 6-digit input component + countdown timer (60s) for the **Resend Code** button.
   - User enters OTP -> clicks **Verify**. Calls `POST /api/auth/otp/verify`.
2. **Cookie Handling:**
   - Because `next.config` rewrites `/api/:path*` to the NestJS backend at `http://localhost:4000/api/:path*`, cookies returned by `AuthInterceptor` (`accessToken` and `refreshToken`) are seamlessly set as HTTP-only cookies in the browser.
3. **Zustand State:**
   - Save the returned `safeUser` object in the auth state store upon successful response.

---

## 7. Security Best Practices

| Security Feature | Implementation |
| :--- | :--- |
| **Hash at Rest** | Never store plain-text OTPs in PostgreSQL; store `SHA-256(code)`. |
| **Brute Force Protection** | Revoke and delete OTP after 5 consecutive incorrect attempts. |
| **Resend Cooldown** | Require minimum 60 seconds interval before issuing a new OTP to the same email. |
| **Short Expiration** | Enforce a strict 10-minute maximum validity window. |
| **Rate Limiting** | Apply `@Throttle()` guards to both `/otp/send` and `/otp/verify` endpoints. |
| **Secret Management** | Never check Google App Passwords into git; store exclusively in `.env`. |
