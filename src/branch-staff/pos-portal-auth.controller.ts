import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Logger,
  Post,
  Query,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Response } from 'express';
import { OAuth2Client } from 'google-auth-library';
import { randomBytes } from 'crypto';
import {
  ApiBody,
  ApiForbiddenResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { plainToInstance } from 'class-transformer';
import { Throttle } from '@nestjs/throttler';
import { AuthService } from '../auth/auth.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { LoginDto } from '../auth/dto/login.dto';
import { PosPortalLoginDto } from './dto/pos-portal-login.dto';
import {
  PosManagerApprovalDto,
  PosManagerApprovalType,
  PosOperatorUnlockDto,
} from './dto/pos-operator-unlock.dto';
import { PosOperatorUnlockPinDto } from './dto/pos-operator-unlock-pin.dto';
import {
  PinLockoutState,
  PosOperatorPinThrottleService,
} from './pos-operator-pin-throttle.service';
import { GoogleAuthDto } from '../auth/dto/google-auth.dto';
import { GoogleCompleteDto } from '../auth/dto/google-complete.dto';
import { AppleAuthDto } from '../auth/dto/apple-auth.dto';
import { RedisService } from '../redis/redis.service';
import { UserResponseDto } from '../users/dto/user-response.dto';
import { User } from '../users/entities/user.entity';
import { AuthenticatedRequest } from '../common/interfaces/authenticated-request.interface';
import { AuditService } from '../audit/audit.service';
import { BranchStaffService, PosBranchSummary } from './branch-staff.service';
import { BranchShiftService } from './branch-shift.service';
import {
  CreatePosWorkspaceDto,
  CreatePosWorkspaceResponseDto,
} from './dto/create-pos-workspace.dto';
import { PosWorkspaceActivationService } from './pos-workspace-activation.service';
import { PosPortalOnboardingService } from './pos-portal-onboarding.service';
import { SupplierStaffService } from '../suppliers/supplier-staff.service';
import { SupplierOnboardingService } from '../suppliers/supplier-onboarding.service';
import { SupplierActivationService } from '../suppliers/supplier-activation.service';
import { CreateSupplierWorkspaceDto } from '../suppliers/dto/create-supplier-workspace.dto';
import { StartSupplierActivationDto } from '../suppliers/dto/start-supplier-activation.dto';
import { extractActiveSupplierId } from '../suppliers/active-supplier.util';
import {
  PosPortalAccessDeniedResponseDto,
  PosPortalAuthResponseDto,
  PosPortalSessionResponseDto,
} from './dto/pos-portal-auth-response.dto';
import {
  PosWorkspaceActivationPaymentResponseDto,
  StartPosWorkspaceActivationDto,
} from './dto/start-pos-workspace-activation.dto';
import { UserRole } from '../auth/roles.enum';

type AuthResult = {
  accessToken: string;
  refreshToken: string;
  user: User;
  isNewUser?: boolean;
};

type PortalAuthSource = 'login' | 'google' | 'apple' | 'session';

type IdentifierLikeDto = {
  identifier?: string;
  username?: string;
  email?: string;
  resolveIdentifier?: () => string;
};

/**
 * Rollback switch for the old "silently provision a QSR branch at sign-in"
 * behaviour. Default OFF — the gate's signup screen replaced it. See the call
 * site in buildPortalSession for why.
 */
function isSignInAutoProvisionEnabled(): boolean {
  return ['1', 'true', 'yes', 'on'].includes(
    String(process.env.POS_SELF_SERVE_AUTO_PROVISION_ON_SIGNIN || '')
      .trim()
      .toLowerCase(),
  );
}

const PORTAL_AUTH_WRITE_THROTTLE = { default: { ttl: 60_000, limit: 10 } };
const PORTAL_AUTH_SESSION_THROTTLE = { default: { ttl: 60_000, limit: 30 } };

// --- Google OAuth redirect flow (iOS / ITP browsers) ----------------------
const GOOGLE_OAUTH_STATE_PREFIX = 'pos:goauth:state:';
const GOOGLE_OAUTH_HANDOFF_PREFIX = 'pos:goauth:handoff:';
// Time the user has to finish picking an account on accounts.google.com.
const GOOGLE_OAUTH_STATE_TTL_SECONDS = 600;
// Time the SPA has to redeem the one-time code after being redirected back.
const GOOGLE_OAUTH_HANDOFF_TTL_SECONDS = 180;
const GOOGLE_OAUTH_SCOPE = 'openid email profile';
// returnUrl origins the redirect flow is allowed to bounce back to. Extend at
// runtime with POS_GOOGLE_REDIRECT_ALLOWED_ORIGINS (comma-separated).
const GOOGLE_OAUTH_DEFAULT_RETURN_ORIGINS = [
  'https://pos.suuq-s.com',
  'https://www.pos.suuq-s.com',
  'http://localhost:4174',
  'http://localhost:5173',
];

/**
 * Which branch a sign-in lands on.
 *
 * Branches that open with their trading locked — never paid for, or lapsed —
 * are part of the session now, and must not turn a sign-in that used to walk
 * straight into the owner's one working branch into a branch picker. So the
 * question is asked of the PAID branches first: exactly one of those is the
 * default, and the locked ones stay a click away in the branch switcher. Only
 * an account with nothing paid falls back to counting every branch.
 */
export function resolveDefaultBranchSelection(
  branches: Array<{ branchId: number; salesLocked?: boolean }>,
): { defaultBranchId: number | null; requiresBranchSelection: boolean } {
  const paid = branches.filter((branch) => !branch.salesLocked);
  const pool = paid.length ? paid : branches;
  return {
    defaultBranchId: pool.length === 1 ? pool[0].branchId : null,
    requiresBranchSelection: pool.length > 1,
  };
}

@ApiTags('POS Portal Auth')
@Controller('pos-portal/auth')
export class PosPortalAuthController {
  private readonly logger = new Logger(PosPortalAuthController.name);

  constructor(
    private readonly authService: AuthService,
    private readonly branchStaffService: BranchStaffService,
    private readonly branchShiftService: BranchShiftService,
    private readonly posPortalOnboardingService: PosPortalOnboardingService,
    private readonly posWorkspaceActivationService: PosWorkspaceActivationService,
    private readonly supplierStaffService: SupplierStaffService,
    private readonly supplierOnboardingService: SupplierOnboardingService,
    private readonly supplierActivationService: SupplierActivationService,
    private readonly auditService: AuditService,
    private readonly configService: ConfigService,
    private readonly redisService: RedisService,
    private readonly pinThrottleService: PosOperatorPinThrottleService,
  ) {}

  private resolveIdentifier(dto: IdentifierLikeDto): string {
    if (dto && typeof dto.resolveIdentifier === 'function') {
      return String(dto.resolveIdentifier() || '').trim();
    }

    return String(dto?.identifier || dto?.username || dto?.email || '').trim();
  }

  @Post('login')
  @HttpCode(HttpStatus.OK)
  @Throttle(PORTAL_AUTH_WRITE_THROTTLE)
  @ApiOperation({
    summary:
      'Authenticate the POS portal with email/password or username/password and resolve branch workspaces',
  })
  @ApiBody({ type: PosPortalLoginDto })
  @ApiOkResponse({ type: PosPortalAuthResponseDto })
  @ApiForbiddenResponse({ type: PosPortalAccessDeniedResponseDto })
  @ApiUnauthorizedResponse({ description: 'Invalid credentials or token data' })
  @ApiTooManyRequestsResponse({ description: 'Too many auth attempts' })
  async login(
    @Body() dto: PosPortalLoginDto,
    @Req() req: AuthenticatedRequest,
  ) {
    const identifier = this.resolveIdentifier(dto);
    const result = await this.authService.loginWithIdentifier(
      identifier,
      dto.password,
    );
    return this.buildAuthResponse(result, req, 'login');
  }

  @Post('operator-unlock')
  @HttpCode(HttpStatus.OK)
  @Throttle(PORTAL_AUTH_WRITE_THROTTLE)
  async operatorUnlock(
    @Body() dto: PosOperatorUnlockDto,
    @Req() req: AuthenticatedRequest,
  ) {
    const result = await this.authService.loginWithIdentifier(
      this.resolveIdentifier(dto),
      dto.password,
    );
    const branchAccess = await this.resolveBranchAccess(
      result.user,
      dto.branchId,
    );

    // Shift-window enforcement: OPERATOR-only users may not unlock outside
    // their assigned shift window. Managers/owners are always permitted.
    const isOperatorOnly =
      !branchAccess.isOwner &&
      !branchAccess.isTenantOwner &&
      branchAccess.role === 'OPERATOR';
    if (isOperatorOnly) {
      const allowed = await this.branchShiftService.isUserAllowedNow(
        branchAccess.branchId,
        result.user.id,
        new Date(),
        branchAccess.timezone ?? null,
      );
      if (!allowed) {
        throw new ForbiddenException({
          code: 'POS_OPERATOR_NO_ACTIVE_SHIFT',
          message:
            'Your shift has not started yet or has already ended. Contact your manager.',
        });
      }
    }

    const authenticatedUser = await this.authService.buildAuthenticatedUser(
      result.user,
    );
    const operatorAccessToken =
      await this.authService.generateScopedAccessToken(
        this.buildScopedPosClaims(
          authenticatedUser,
          branchAccess,
          'pos_operator',
        ),
        '8h',
      );

    return {
      operatorAccessToken,
      user: this.serializeUser(authenticatedUser),
      branch: branchAccess,
    };
  }

  /**
   * Quick unlock for a QSR waiter at the register lock screen.
   *
   * Unlike every other route on this controller this one is guarded: the till
   * is already signed in when it locks, so requiring the portal session token
   * means a 4-digit PIN can only be attacked from inside an authenticated
   * branch session, never from the open internet.
   *
   * `userId` comes from the tile the waiter tapped — the PIN is verified
   * against that one person and is never used to look anyone up. On success
   * this mints exactly the same 8h pos_operator token as the password path, so
   * guards, permissions and revocation behave identically.
   */
  @Post('operator-unlock-pin')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard)
  @Throttle(PORTAL_AUTH_WRITE_THROTTLE)
  @ApiOperation({ summary: 'Unlock the register with a QSR waiter quick PIN.' })
  @ApiTooManyRequestsResponse({ description: 'Too many failed PIN attempts.' })
  async operatorUnlockPin(
    @Body() dto: PosOperatorUnlockPinDto,
    @Req() req: AuthenticatedRequest,
  ) {
    // The caller must already hold a portal session on this branch.
    await this.branchStaffService.assertIsBranchMember(req.user, dto.branchId);

    const existingLock = await this.pinThrottleService.getLockoutState(
      dto.branchId,
      dto.userId,
    );
    if (existingLock.locked) {
      throw this.buildPinLockoutError(existingLock);
    }

    const assignment = await this.branchStaffService.verifyUnlockPin(
      dto.branchId,
      dto.userId,
      dto.pin,
    );

    if (!assignment?.user) {
      const lock = await this.pinThrottleService.recordFailure(
        dto.branchId,
        dto.userId,
      );
      if (lock.locked) {
        throw this.buildPinLockoutError(lock);
      }
      // Same message whether the PIN was wrong, the waiter has no PIN, or the
      // lane is no longer eligible — none of that is worth leaking.
      throw new UnauthorizedException({
        code: 'POS_OPERATOR_PIN_INVALID',
        message: 'That PIN did not match. Try again or use your password.',
      });
    }

    const branchAccess = await this.resolveBranchAccess(
      assignment.user,
      dto.branchId,
    );

    // Same shift gate as the password path — a PIN must not become a way to
    // sign in outside an assigned shift.
    const isOperatorOnly =
      !branchAccess.isOwner &&
      !branchAccess.isTenantOwner &&
      branchAccess.role === 'OPERATOR';
    if (isOperatorOnly) {
      const allowed = await this.branchShiftService.isUserAllowedNow(
        branchAccess.branchId,
        assignment.user.id,
        new Date(),
        branchAccess.timezone ?? null,
      );
      if (!allowed) {
        throw new ForbiddenException({
          code: 'POS_OPERATOR_NO_ACTIVE_SHIFT',
          message:
            'Your shift has not started yet or has already ended. Contact your manager.',
        });
      }
    }

    await this.pinThrottleService.clearFailures(dto.branchId, dto.userId);

    const authenticatedUser = await this.authService.buildAuthenticatedUser(
      assignment.user,
    );
    const operatorAccessToken =
      await this.authService.generateScopedAccessToken(
        this.buildScopedPosClaims(
          authenticatedUser,
          branchAccess,
          'pos_operator',
        ),
        '8h',
      );

    await this.recordPortalAuthEvent({
      action: 'pos_portal.auth.operator_unlock_pin.success',
      event: 'pos_portal_operator_unlock_pin_success',
      level: 'log',
      req,
      user: assignment.user,
      meta: { branchId: dto.branchId, method: 'PIN' },
    });

    return {
      operatorAccessToken,
      user: this.serializeUser(authenticatedUser),
      branch: branchAccess,
    };
  }

  private buildPinLockoutError(lock: PinLockoutState): HttpException {
    const isBranch = lock.scope === 'BRANCH';
    return new HttpException(
      {
        code: isBranch
          ? 'POS_OPERATOR_PIN_DISABLED'
          : 'POS_OPERATOR_PIN_LOCKED',
        message: isBranch
          ? 'Quick unlock is temporarily disabled at this branch after too many failed attempts. Sign in with a username and password.'
          : 'Too many incorrect PIN attempts. Sign in with your username and password, or try again later.',
        retryAfterSeconds: lock.retryAfterSeconds,
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  @Post('manager-approval')
  @HttpCode(HttpStatus.OK)
  @Throttle(PORTAL_AUTH_WRITE_THROTTLE)
  async managerApproval(
    @Body() dto: PosManagerApprovalDto,
    @Req() req: AuthenticatedRequest,
  ) {
    const result = await this.authService.loginWithIdentifier(
      this.resolveIdentifier(dto),
      dto.password,
    );
    const branchAccess = await this.resolveBranchAccess(
      result.user,
      dto.branchId,
    );

    if (!this.canIssueManagerApproval(branchAccess)) {
      throw new ForbiddenException(
        'Manager approval requires an owner or manager account for this branch.',
      );
    }

    const authenticatedUser = await this.authService.buildAuthenticatedUser(
      result.user,
    );
    const approvalAccessToken =
      await this.authService.generateScopedAccessToken(
        {
          ...this.buildScopedPosClaims(
            authenticatedUser,
            {
              ...branchAccess,
              role: 'MANAGER' as any,
            },
            'pos_manager_approval',
          ),
          approvalType: String(dto.approvalType || '')
            .trim()
            .toUpperCase(),
        },
        '15m',
      );

    await this.recordPortalAuthEvent({
      action: 'pos_portal.auth.manager_approval.success',
      event: 'pos_portal_manager_approval_success',
      level: 'log',
      req,
      user: result.user,
      meta: {
        approvalType: dto.approvalType,
        branchId: dto.branchId,
      },
    });

    return {
      approvalAccessToken,
      approvalType: String(dto.approvalType || '')
        .trim()
        .toUpperCase(),
      user: this.serializeUser(authenticatedUser),
      branch: branchAccess,
    };
  }

  @Post('google')
  @HttpCode(HttpStatus.OK)
  @Throttle(PORTAL_AUTH_WRITE_THROTTLE)
  @ApiOperation({
    summary:
      'Exchange a Google ID token for a POS portal session and branch workspaces',
  })
  @ApiBody({ type: GoogleAuthDto })
  @ApiOkResponse({ type: PosPortalAuthResponseDto })
  @ApiForbiddenResponse({ type: PosPortalAccessDeniedResponseDto })
  @ApiUnauthorizedResponse({ description: 'Invalid Google token' })
  @ApiTooManyRequestsResponse({ description: 'Too many auth attempts' })
  async google(@Body() dto: GoogleAuthDto, @Req() req: AuthenticatedRequest) {
    const result = await this.authService.googleLogin(dto);
    return this.buildAuthResponse(result, req, 'google');
  }

  // ---------------------------------------------------------------------------
  // Google OAuth redirect flow (iOS / ITP browsers).
  //
  // Every browser on iOS — including "Chrome" — runs on WebKit, whose
  // Intelligent Tracking Prevention blocks the third-party cookies that the
  // Google Identity Services popup/credential flow relies on. That makes the
  // GIS button flaky on iOS (works sometimes, fails other times). This is a
  // top-level OAuth 2.0 authorization-code flow: every hop is first-party
  // navigation, so ITP does not apply. It reuses googleLogin() +
  // buildAuthResponse() so the session it produces is identical to
  // POST /pos-portal/auth/google. The session is handed back to the SPA via a
  // single-use code in the URL fragment (never tokens in the URL).
  //
  //   start  -> 302 to accounts.google.com (state stored in Redis)
  //   callback -> exchange code, run googleLogin, stash result in Redis,
  //               302 back to the app with #pos_google=<one-time code>
  //   complete -> SPA redeems the one-time code for the portal session JSON
  // ---------------------------------------------------------------------------

  @Get('google/start')
  @Throttle(PORTAL_AUTH_WRITE_THROTTLE)
  @ApiOperation({
    summary:
      'Begin Google OAuth redirect sign-in (top-level flow for iOS / ITP browsers)',
  })
  async googleStart(
    @Query('returnUrl') returnUrlRaw: string,
    @Query('portalKey') portalKeyRaw: string,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ) {
    const returnUrl = this.resolveSafeReturnUrl(returnUrlRaw);
    if (!returnUrl) {
      res.status(HttpStatus.BAD_REQUEST).send('Invalid returnUrl.');
      return;
    }

    const { clientId, clientSecret } = this.getGoogleOAuthConfig();
    if (!clientId || !clientSecret) {
      this.logger.error(
        '[googleStart] GOOGLE_WEB_CLIENT_ID / GOOGLE_CLIENT_SECRET not configured; redirect flow unavailable.',
      );
      res.redirect(
        this.appendHashParam(returnUrl, 'pos_google_error', 'not_configured'),
      );
      return;
    }

    if (!this.redisService.getClient()) {
      this.logger.error(
        '[googleStart] Redis unavailable; redirect flow needs it for state/handoff.',
      );
      res.redirect(
        this.appendHashParam(
          returnUrl,
          'pos_google_error',
          'redirect_unavailable',
        ),
      );
      return;
    }

    const portalKey = String(portalKeyRaw || 'pos').trim() || 'pos';
    const state = randomBytes(24).toString('hex');
    await this.redisService.set(
      `${GOOGLE_OAUTH_STATE_PREFIX}${state}`,
      JSON.stringify({ returnUrl, portalKey }),
      GOOGLE_OAUTH_STATE_TTL_SECONDS,
    );

    const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    authUrl.searchParams.set('client_id', clientId);
    authUrl.searchParams.set('redirect_uri', this.buildGoogleRedirectUri(req));
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('scope', GOOGLE_OAUTH_SCOPE);
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('prompt', 'select_account');
    authUrl.searchParams.set('access_type', 'online');

    res.redirect(authUrl.toString());
  }

  @Get('google/callback')
  @Throttle(PORTAL_AUTH_SESSION_THROTTLE)
  @ApiOperation({
    summary:
      'Google OAuth redirect callback — exchanges the code and hands a one-time session code back to the SPA',
  })
  async googleCallback(
    @Query('code') code: string,
    @Query('state') state: string,
    @Query('error') oauthError: string,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ) {
    const stateKey = state ? `${GOOGLE_OAUTH_STATE_PREFIX}${state}` : '';
    const stateRaw = stateKey ? await this.redisService.get(stateKey) : null;
    if (stateKey) {
      await this.redisService.del(stateKey); // single-use, CSRF protection
    }

    if (!stateRaw) {
      // Without trusted state we cannot trust any returnUrl, so we must not
      // redirect anywhere — show a terminal message instead.
      res
        .status(HttpStatus.BAD_REQUEST)
        .send(
          'Your Google sign-in link has expired. Please return to the app and try again.',
        );
      return;
    }

    let returnUrl = '';
    let portalKey = 'pos';
    try {
      const parsed = JSON.parse(stateRaw);
      returnUrl = this.resolveSafeReturnUrl(parsed?.returnUrl) || '';
      portalKey = String(parsed?.portalKey || 'pos').trim() || 'pos';
    } catch {
      returnUrl = '';
    }
    void portalKey; // carried through state for parity; portalKey is fixed 'pos' server-side
    if (!returnUrl) {
      res.status(HttpStatus.BAD_REQUEST).send('Invalid sign-in state.');
      return;
    }

    if (oauthError || !code) {
      res.redirect(
        this.appendHashParam(
          returnUrl,
          'pos_google_error',
          String(oauthError || 'no_code'),
        ),
      );
      return;
    }

    let idToken = '';
    try {
      const { clientId, clientSecret } = this.getGoogleOAuthConfig();
      const client = new OAuth2Client({
        clientId,
        clientSecret,
        redirectUri: this.buildGoogleRedirectUri(req),
      });
      const { tokens } = await client.getToken(code);
      idToken = String(tokens?.id_token || '');
      if (!idToken) {
        throw new Error('Token response did not include an id_token.');
      }
    } catch (error) {
      this.logger.warn(
        `[googleCallback] Code exchange failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      res.redirect(
        this.appendHashParam(returnUrl, 'pos_google_error', 'exchange_failed'),
      );
      return;
    }

    let record:
      | { ok: true; payload: unknown }
      | { ok: false; status: number; body: unknown };
    try {
      const result = await this.authService.googleLogin({ idToken });
      const payload = await this.buildAuthResponse(result, req, 'google');
      record = { ok: true, payload };
    } catch (error) {
      if (error instanceof HttpException) {
        // Preserve the exact onboarding / access-denied body + status so the
        // SPA replays it identically to the POST /google path.
        record = {
          ok: false,
          status: error.getStatus(),
          body: error.getResponse(),
        };
      } else {
        this.logger.error(
          `[googleCallback] Google login failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        record = {
          ok: false,
          status: HttpStatus.INTERNAL_SERVER_ERROR,
          body: {
            code: 'GOOGLE_LOGIN_FAILED',
            message: 'Unable to complete Google sign-in.',
          },
        };
      }
    }

    const handoff = randomBytes(24).toString('hex');
    await this.redisService.set(
      `${GOOGLE_OAUTH_HANDOFF_PREFIX}${handoff}`,
      JSON.stringify(record),
      GOOGLE_OAUTH_HANDOFF_TTL_SECONDS,
    );

    res.redirect(this.appendHashParam(returnUrl, 'pos_google', handoff));
  }

  @Post('google/complete')
  @HttpCode(HttpStatus.OK)
  @Throttle(PORTAL_AUTH_WRITE_THROTTLE)
  @ApiOperation({
    summary:
      'Redeem a one-time Google redirect code for the POS portal session',
  })
  @ApiBody({ type: GoogleCompleteDto })
  @ApiOkResponse({ type: PosPortalAuthResponseDto })
  @ApiForbiddenResponse({ type: PosPortalAccessDeniedResponseDto })
  @ApiUnauthorizedResponse({
    description: 'Expired or invalid completion code',
  })
  async googleComplete(@Body() dto: GoogleCompleteDto) {
    const code = String(dto?.code || '').trim();
    if (!code) {
      throw new UnauthorizedException({
        code: 'GOOGLE_HANDOFF_INVALID',
        message: 'Missing Google sign-in completion code.',
      });
    }

    const key = `${GOOGLE_OAUTH_HANDOFF_PREFIX}${code}`;
    const raw = await this.redisService.get(key);
    await this.redisService.del(key); // single-use

    if (!raw) {
      throw new UnauthorizedException({
        code: 'GOOGLE_HANDOFF_EXPIRED',
        message: 'This Google sign-in has expired. Please try again.',
      });
    }

    let record: {
      ok?: boolean;
      payload?: unknown;
      status?: number;
      body?: unknown;
    };
    try {
      record = JSON.parse(raw);
    } catch {
      throw new UnauthorizedException({
        code: 'GOOGLE_HANDOFF_INVALID',
        message: 'Unable to complete Google sign-in. Please try again.',
      });
    }

    if (record?.ok) {
      return record.payload;
    }

    // Replay the original error (e.g. POS_PORTAL_ACCESS_DENIED /
    // POS_PORTAL_ACTIVATION_REQUIRED) so onboarding handling is unchanged.
    throw new HttpException(
      record?.body ?? { message: 'Unable to complete Google sign-in.' },
      record?.status || HttpStatus.FORBIDDEN,
    );
  }

  // --- Google OAuth redirect helpers -----------------------------------------

  private getGoogleOAuthConfig(): { clientId: string; clientSecret: string } {
    const clientId =
      this.configService.get<string>('GOOGLE_WEB_CLIENT_ID') ??
      this.configService.get<string>('GOOGLE_CLIENT_ID') ??
      '';
    const clientSecret =
      this.configService.get<string>('GOOGLE_CLIENT_SECRET') ?? '';
    return { clientId, clientSecret };
  }

  private buildGoogleRedirectUri(req: AuthenticatedRequest): string {
    const override = String(
      this.configService.get<string>('GOOGLE_OAUTH_REDIRECT_URI') || '',
    ).trim();
    if (override) {
      return override;
    }
    // trust proxy is enabled (main.ts), so req.protocol reflects x-forwarded-proto.
    const host = req.get('host');
    return `${req.protocol}://${host}/api/pos-portal/auth/google/callback`;
  }

  private getAllowedReturnOrigins(): Set<string> {
    const extra = String(
      this.configService.get<string>('POS_GOOGLE_REDIRECT_ALLOWED_ORIGINS') ||
        '',
    )
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean);
    return new Set([...GOOGLE_OAUTH_DEFAULT_RETURN_ORIGINS, ...extra]);
  }

  private resolveSafeReturnUrl(raw: unknown): string | null {
    const value = String(raw || '').trim();
    if (!value) {
      return null;
    }
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return null;
    }
    const isLocalhost =
      url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    if (
      url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && isLocalhost)
    ) {
      return null;
    }
    if (!this.getAllowedReturnOrigins().has(url.origin)) {
      return null;
    }
    url.hash = ''; // we set the fragment ourselves on the way back
    return url.toString();
  }

  private appendHashParam(
    returnUrl: string,
    key: string,
    value: string,
  ): string {
    const url = new URL(returnUrl);
    url.hash = `${key}=${encodeURIComponent(value)}`;
    return url.toString();
  }

  @Post('apple')
  @HttpCode(HttpStatus.OK)
  @Throttle(PORTAL_AUTH_WRITE_THROTTLE)
  @ApiOperation({
    summary:
      'Exchange an Apple identity token for a POS portal session and branch workspaces',
  })
  @ApiBody({ type: AppleAuthDto })
  @ApiOkResponse({ type: PosPortalAuthResponseDto })
  @ApiForbiddenResponse({ type: PosPortalAccessDeniedResponseDto })
  @ApiUnauthorizedResponse({ description: 'Invalid Apple token' })
  @ApiTooManyRequestsResponse({ description: 'Too many auth attempts' })
  async apple(@Body() dto: AppleAuthDto, @Req() req: AuthenticatedRequest) {
    const result = await this.authService.appleLogin(dto);
    return this.buildAuthResponse(result, req, 'apple');
  }

  @Get('session')
  @UseGuards(JwtAuthGuard)
  @Throttle(PORTAL_AUTH_SESSION_THROTTLE)
  @ApiOperation({
    summary:
      'Resolve the current POS portal session from an existing JWT and branch workspaces',
  })
  @ApiOkResponse({ type: PosPortalSessionResponseDto })
  @ApiForbiddenResponse({ type: PosPortalAccessDeniedResponseDto })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token' })
  @ApiTooManyRequestsResponse({ description: 'Too many session lookups' })
  async session(@Req() req: AuthenticatedRequest) {
    const user = await this.authService.getUsersService().findById(req.user.id);
    const authenticatedUser =
      await this.authService.buildAuthenticatedUser(user);
    const bearerToken = this.extractBearerToken(req);

    let session;

    try {
      session = await this.buildPortalSession(user, req, 'session');
    } catch (error) {
      throw this.decoratePortalAccessError(error, bearerToken);
    }

    return {
      user: this.serializeUser(authenticatedUser),
      ...session,
    };
  }

  // 'activation/ebirr' is the old path, kept so a till that has not reloaded
  // yet still reaches this handler.
  @Post(['activation/payment', 'activation/ebirr'])
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  @Throttle(PORTAL_AUTH_WRITE_THROTTLE)
  @ApiOperation({
    summary:
      'Submit proof of a transfer made to activate a pending POS branch workspace',
  })
  @ApiBody({ type: StartPosWorkspaceActivationDto })
  @ApiOkResponse({ type: PosWorkspaceActivationPaymentResponseDto })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token' })
  async submitWorkspaceActivationPayment(
    @Body() dto: StartPosWorkspaceActivationDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.posWorkspaceActivationService.startActivationPayment(
      {
        id: req.user.id,
        roles: req.user.roles,
      },
      dto,
    );
  }

  @Post('workspace')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.CREATED)
  @Throttle(PORTAL_AUTH_WRITE_THROTTLE)
  @ApiOperation({
    summary:
      'Create the first POS tenant and branch workspace for an authenticated user without POS access',
  })
  @ApiBody({ type: CreatePosWorkspaceDto })
  @ApiOkResponse({ type: CreatePosWorkspaceResponseDto })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token' })
  async createWorkspace(
    @Body() dto: CreatePosWorkspaceDto,
    @Req() req: AuthenticatedRequest,
  ) {
    const user = await this.authService.getUsersService().findById(req.user.id);

    const created =
      await this.posPortalOnboardingService.createWorkspaceForUser(user, dto);

    // The second half of the signup funnel. Removing the sign-in auto-provision
    // took away `pos_portal.auth.trial_workspace_provisioned`, which was the
    // only count of new POS businesses — this replaces it, and carries the
    // chosen format so we can see what people actually run.
    await this.recordPortalAuthEvent({
      action: 'pos_portal.workspace.self_serve_created',
      event: 'pos_portal_workspace_self_serve_created',
      level: 'log',
      req,
      user,
      meta: {
        branchId: created.workspace.branchId,
        tenantId: created.workspace.tenantId,
        serviceFormat: dto.serviceFormat ?? null,
        trial: Boolean(created.trial),
        onboardingState: created.onboardingState,
      },
    });

    // Creating the branch granted POS_MANAGER, but the caller's token was
    // minted before it — and the @Roles guards read roles from the token. Left
    // as it was, the owner walked into a register that could load no products
    // until they signed out and in again. Hand back a pair carrying the grant.
    const tokens = await this.authService.issueTokensForUserId(user.id);

    return {
      ...created,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
    };
  }

  @Post('supplier-workspace')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.CREATED)
  @Throttle(PORTAL_AUTH_WRITE_THROTTLE)
  @ApiOperation({
    summary:
      'Create a first-class supplier (wholesaler) account for an authenticated user',
  })
  @ApiBody({ type: CreateSupplierWorkspaceDto })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token' })
  async createSupplierWorkspace(
    @Body() dto: CreateSupplierWorkspaceDto,
    @Req() req: AuthenticatedRequest,
  ) {
    const user = await this.authService.getUsersService().findById(req.user.id);
    const created =
      await this.supplierOnboardingService.createSupplierAccountForUser(
        user,
        dto,
      );
    // Same as createWorkspace: SUPPLIER_ACCOUNT was just granted, and the
    // caller's token predates it.
    const tokens = await this.authService.issueTokensForUserId(user.id);
    return {
      ...created,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
    };
  }

  @Post(['supplier-activation/payment', 'supplier-activation/ebirr'])
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  @Throttle(PORTAL_AUTH_WRITE_THROTTLE)
  @ApiOperation({
    summary:
      'Submit proof of a transfer made to activate a supplier subscription',
  })
  @ApiBody({ type: StartSupplierActivationDto })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token' })
  async submitSupplierActivationPayment(
    @Body() dto: StartSupplierActivationDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.supplierActivationService.startActivationPayment(
      {
        id: req.user.id,
        roles: req.user.roles,
        supplierId: extractActiveSupplierId(req),
      },
      dto,
    );
  }

  @Get('supplier-activation')
  @UseGuards(JwtAuthGuard)
  @Throttle(PORTAL_AUTH_SESSION_THROTTLE)
  @ApiOperation({
    summary: 'Resolve the supplier subscription / activation state',
  })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token' })
  async supplierActivationState(@Req() req: AuthenticatedRequest) {
    return this.supplierActivationService.getActivationState({
      id: req.user.id,
      roles: req.user.roles,
      supplierId: extractActiveSupplierId(req),
    });
  }

  @Post('link-google')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  @Throttle(PORTAL_AUTH_WRITE_THROTTLE)
  @ApiOperation({
    summary:
      'Link a verified Google account to the currently authenticated POS portal user',
  })
  @ApiBody({ type: GoogleAuthDto })
  @ApiOkResponse({ description: 'Google account linked successfully.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token' })
  async linkGoogle(
    @Body() dto: GoogleAuthDto,
    @Req() req: AuthenticatedRequest,
  ) {
    const verified = await this.authService.verifyGoogleIdToken(dto.idToken);
    return this.branchStaffService.linkGoogleAccount(
      { id: req.user.id },
      verified.sub,
      verified.email,
    );
  }

  private async buildAuthResponse(
    result: AuthResult,
    req: AuthenticatedRequest,
    source: PortalAuthSource,
  ) {
    let session;

    try {
      session = await this.buildPortalSession(
        result.user,
        req,
        source,
        result.isNewUser ?? false,
      );
    } catch (error) {
      throw this.decoratePortalAccessError(error, result.accessToken);
    }

    if (source === 'google' || source === 'apple') {
      await this.recordPortalAuthEvent({
        action: `pos_portal.auth.${source}.success`,
        event: 'pos_portal_auth_success',
        level: 'log',
        req,
        user: result.user,
        meta: {
          source,
          branchCount: session.branches.length,
          defaultBranchId: session.defaultBranchId,
          requiresBranchSelection: session.requiresBranchSelection,
        },
      });
    }

    return {
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
      user: this.serializeUser(result.user),
      ...session,
    };
  }

  private async buildPortalSession(
    user: User,
    req: AuthenticatedRequest,
    source: PortalAuthSource,
    isNewUser = false,
  ) {
    // Multi-supplier: an account may own several supplier profiles. Resolve the
    // full set for the switcher, and pick the active one from the caller's
    // `x-supplier-id` selection (falling back to the primary supplier).
    const preferredSupplierId = extractActiveSupplierId(req);
    const [allBranches, resolvedSuppliers] = await Promise.all([
      this.branchStaffService.getPosBranchSummariesForUser({
        id: user.id,
        roles: user.roles,
      }),
      this.supplierStaffService.getSupplierContextsForUser({
        id: user.id,
        roles: user.roles,
      }),
    ]);
    const availableSuppliers = Array.isArray(resolvedSuppliers)
      ? resolvedSuppliers
      : [];
    const supplier =
      (preferredSupplierId &&
        availableSuppliers.find(
          (s) => s.supplierProfileId === preferredSupplierId,
        )) ||
      availableSuppliers[0] ||
      null;
    const supplierSelection = {
      supplier,
      availableSuppliers,
      activeSupplierId: supplier?.supplierProfileId ?? null,
      requiresSupplierSelection: availableSuppliers.length > 1,
    };

    // Shift-window enforcement: operators with shift assignments may only
    // log in during their active shift window. Managers/owners are exempt.
    // The operator-unlock (Register Lock Shell) endpoint enforces the same
    // check independently — see the operatorUnlock() handler above.
    const nowUtc = new Date();
    const branches: typeof allBranches = [];
    for (const branch of allBranches) {
      const isOperatorOnly =
        !branch.isOwner && !branch.isTenantOwner && branch.role === 'OPERATOR';
      if (isOperatorOnly) {
        const allowed = await this.branchShiftService.isUserAllowedNow(
          branch.branchId,
          user.id,
          nowUtc,
          branch.timezone ?? null,
        );
        if (!allowed) continue; // filter this branch out
      }
      branches.push(branch);
    }

    // If the user had branches before filtering but none remain,
    // they are outside their shift on every assigned branch.
    if (allBranches.length > 0 && branches.length === 0) {
      throw new ForbiddenException({
        code: 'OUTSIDE_SHIFT_HOURS',
        message:
          'Your shift has not started yet. You can only log in during your assigned shift hours.',
      });
    }

    if (!branches.length) {
      // Superseded by the signup screen, and off by default.
      //
      // This used to hand a brand-new Google signup a QSR branch on the spot.
      // It got them into a working POS in zero screens, but roughly three in
      // four owners do not run a QSR — so most arrived in the wrong lane and had
      // to find the re-lane step in Seller HQ to fix it. It also only ever fired
      // for Google (`isNewUser` is set by googleLogin alone), leaving Apple and
      // username/password signups to the paywall.
      //
      // Now every branchless sign-in gets the same 403 + onboardingAccessToken,
      // and the gate asks one question before creating anything. Kept behind a
      // flag purely as an instant rollback if that extra screen costs more
      // signups than the right lane is worth.
      if (isNewUser && !supplier && isSignInAutoProvisionEnabled()) {
        let provisioned: { tenantId: number; branchId: number } | null = null;

        try {
          provisioned =
            await this.posPortalOnboardingService.createTrialWorkspaceForNewUser(
              user,
            );
        } catch (error) {
          // Never break sign-in over this — fall through to the onboarding
          // gates, which can still create the workspace by hand.
          this.logger.error(
            `Auto-provisioning a trial workspace for new user #${user.id} failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }

        if (provisioned) {
          const provisionedBranches =
            await this.branchStaffService.getPosBranchSummariesForUser({
              id: user.id,
              roles: user.roles,
            });

          if (provisionedBranches.length) {
            await this.recordPortalAuthEvent({
              action: 'pos_portal.auth.trial_workspace_provisioned',
              event: 'pos_portal_auth_trial_workspace_provisioned',
              level: 'log',
              req,
              user,
              meta: {
                source,
                branchId: provisioned.branchId,
                tenantId: provisioned.tenantId,
              },
            });

            return {
              branches: provisionedBranches,
              ...supplierSelection,
              defaultBranchId: provisionedBranches[0].branchId,
              requiresBranchSelection: false,
              portalKey: 'pos',
            };
          }
        }
      }

      // A first-class supplier account is branch-independent: if the user has a
      // supplier identity, return a valid branchless supplier session instead of
      // denying POS access. The supplier portal surfaces its own activation gate
      // (when activationStatus !== ACTIVE), and dual-account users still reach
      // their POS branches once they have any.
      if (supplier) {
        return {
          branches: [],
          ...supplierSelection,
          defaultBranchId: null,
          requiresBranchSelection: false,
          portalKey: 'pos',
        };
      }

      const activationCandidates =
        await this.branchStaffService.getPosWorkspaceActivationCandidatesForUser(
          {
            id: user.id,
            roles: user.roles,
          },
        );

      if (activationCandidates.length) {
        const pricing = this.branchStaffService.getPosWorkspacePricing();

        await this.recordPortalAuthEvent({
          action: 'pos_portal.auth.activation_required',
          event: 'pos_portal_auth_activation_required',
          level: 'warn',
          req,
          user,
          meta: {
            source,
            branchCount: 0,
            activationCandidateCount: activationCandidates.length,
          },
        });

        throw new ForbiddenException({
          code: 'POS_PORTAL_ACTIVATION_REQUIRED',
          message:
            'Your account is linked to branch workspaces, but POS-S activation is still required before you can open them.',
          onboardingState: 'BRANCH_WORKSPACE_ACTIVATION_REQUIRED',
          pricing,
          activationCandidates,
          details: {
            pricing,
            activationCandidates,
            onboardingState: 'BRANCH_WORKSPACE_ACTIVATION_REQUIRED',
          },
        });
      }

      // Every branchless sign-in reaches here now that the gate asks before
      // provisioning — this is the first half of the signup funnel, not an
      // incident, so it logs rather than warns. Genuine access problems (outside
      // shift hours, a deactivated branch) throw earlier and keep their levels.
      //
      // Pair with `pos_portal.workspace.self_serve_created`: the ratio between
      // the two is the signup conversion rate.
      await this.recordPortalAuthEvent({
        action: 'pos_portal.auth.access_denied',
        event: 'pos_portal_auth_access_denied',
        level: 'log',
        req,
        user,
        meta: {
          source,
          branchCount: 0,
          accountCreated: isNewUser,
          funnelStage: 'AWAITING_BUSINESS_SETUP',
        },
      });

      throw new ForbiddenException({
        code: 'POS_PORTAL_ACCESS_DENIED',
        message:
          source === 'google' && isNewUser
            ? 'Your Google account was created successfully, but it is not linked to any active POS branch workspace yet.'
            : 'This account is not linked to any active POS branch workspace.',
        accountCreated: source === 'google' && isNewUser,
        onboardingState:
          source === 'google' && isNewUser
            ? 'ACCOUNT_CREATED_BRANCH_LINK_REQUIRED'
            : undefined,
        details: {
          accountCreated: source === 'google' && isNewUser,
          onboardingState:
            source === 'google' && isNewUser
              ? 'ACCOUNT_CREATED_BRANCH_LINK_REQUIRED'
              : undefined,
        },
      });
    }

    return {
      branches,
      ...supplierSelection,
      ...resolveDefaultBranchSelection(branches),
      portalKey: 'pos',
    };
  }

  private async resolveBranchAccess(user: User, branchId: number) {
    const branches = await this.branchStaffService.getPosBranchSummariesForUser(
      {
        id: user.id,
        roles: user.roles,
      },
    );
    const branchAccess = branches.find(
      (branch) => Number(branch.branchId) === Number(branchId),
    );

    if (!branchAccess) {
      throw new ForbiddenException(
        'This account does not have access to the requested POS branch.',
      );
    }

    return branchAccess;
  }

  private buildScopedPosClaims(
    user: User,
    branchAccess: PosBranchSummary,
    tokenType: 'pos_operator' | 'pos_manager_approval',
  ) {
    const roleSet = new Set<string>();
    const managerLike = this.canIssueManagerApproval(branchAccess);

    if (managerLike) {
      roleSet.add(UserRole.POS_MANAGER);
    } else {
      roleSet.add(UserRole.POS_OPERATOR);
    }

    return {
      sub: user.id,
      email: user.email,
      roles: Array.from(roleSet),
      tokenType,
      branchId: branchAccess.branchId,
      branchRole: branchAccess.role,
      permissions: Array.isArray(branchAccess.permissions)
        ? branchAccess.permissions
        : [],
      assignedSurfaces: Array.isArray(branchAccess.assignedSurfaces)
        ? branchAccess.assignedSurfaces
        : [],
      capabilities: Array.isArray(branchAccess.capabilities)
        ? branchAccess.capabilities
        : [],
      isOwner: branchAccess.isOwner,
      isTenantOwner: branchAccess.isTenantOwner,
      posExperienceProfileCode: branchAccess.posExperienceProfileCode ?? null,
    };
  }

  private canIssueManagerApproval(branchAccess: PosBranchSummary) {
    return (
      branchAccess.isOwner ||
      branchAccess.isTenantOwner ||
      String(branchAccess.role || '')
        .trim()
        .toUpperCase() === 'MANAGER'
    );
  }

  private serializeUser(user: User) {
    return plainToInstance(UserResponseDto, user, {
      excludeExtraneousValues: true,
    });
  }

  private async recordPortalAuthEvent(params: {
    action: string;
    event: string;
    level: 'log' | 'warn';
    req: AuthenticatedRequest;
    user: User;
    meta?: Record<string, unknown>;
  }) {
    const requestMeta = {
      sourceIp: this.resolveSourceIp(params.req),
      userAgent: this.resolveUserAgent(params.req),
      path: params.req?.route?.path ?? params.req?.url ?? null,
      method: params.req?.method ?? null,
    };
    const payload = {
      event: params.event,
      action: params.action,
      userId: params.user.id,
      email: params.user.email,
      ...requestMeta,
      ...(params.meta ?? {}),
    };

    this.logger[params.level](JSON.stringify(payload));

    try {
      await this.auditService.log({
        action: params.action,
        targetType: 'USER',
        targetId: params.user.id,
        actorId: params.user.id,
        actorEmail: params.user.email,
        meta: {
          ...requestMeta,
          ...(params.meta ?? {}),
        },
      });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Unknown audit log failure';
      this.logger.warn(
        `Failed to persist POS portal auth audit action=${params.action} userId=${params.user.id}: ${message}`,
      );
    }
  }

  private resolveSourceIp(req: AuthenticatedRequest): string | null {
    const forwarded = req?.headers?.['x-forwarded-for'];
    const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded;
    if (typeof raw === 'string' && raw.trim()) {
      return raw.split(',')[0].trim();
    }
    return req?.ip ?? null;
  }

  private resolveUserAgent(req: AuthenticatedRequest): string | null {
    const raw = req?.headers?.['user-agent'];
    if (Array.isArray(raw)) return raw[0] ?? null;
    return typeof raw === 'string' && raw.trim() ? raw : null;
  }

  private decoratePortalAccessError(
    error: unknown,
    accessToken?: string | null,
  ) {
    const response =
      error instanceof ForbiddenException ? error.getResponse() : null;
    const token = String(accessToken || '').trim();

    if (
      response &&
      typeof response === 'object' &&
      (response as any).code === 'POS_PORTAL_ACTIVATION_REQUIRED'
    ) {
      return new ForbiddenException({
        ...(response as Record<string, unknown>),
        activationAccessToken: token || undefined,
        details: {
          ...(((response as any).details as Record<string, unknown>) || {}),
          activationAccessToken: token || undefined,
        },
      });
    }

    if (
      response &&
      typeof response === 'object' &&
      (response as any).code === 'POS_PORTAL_ACCESS_DENIED'
    ) {
      return new ForbiddenException({
        ...(response as Record<string, unknown>),
        onboardingAccessToken: token || undefined,
        details: {
          ...(((response as any).details as Record<string, unknown>) || {}),
          onboardingAccessToken: token || undefined,
        },
      });
    }

    return error;
  }

  private extractBearerToken(req: AuthenticatedRequest): string {
    const raw = req?.headers?.authorization;
    const header = Array.isArray(raw) ? raw[0] : raw;

    if (typeof header !== 'string') {
      return '';
    }

    const match = header.match(/^Bearer\s+(.+)$/i);
    return match?.[1]?.trim() || '';
  }
}
