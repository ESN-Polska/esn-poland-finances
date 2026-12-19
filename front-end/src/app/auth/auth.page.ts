import { Component, Input, OnInit } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { ActionSheetController, ToastController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { environment as env } from '@env';
import { AppService } from '../app.service';
import { copyTextToClipboard } from '../utils/clipboard-utils';

@Component({
  selector: 'app-auth',
  templateUrl: './auth.page.html',
  styleUrls: ['./auth.page.scss']
})
export class AuthPage implements OnInit {
  @Input() token?: string;
  @Input() returnUrl?: string;

  public isProcessing = false;
  public isGuestLogin = false;
  public guestErrorKey: string | null = null;
  public pendingGuestToken: string | null = null;
  private isHandlingAuthCallback = false;

  public get isGuestInvitation(): boolean {
    return !!this.pendingGuestToken && !this.guestErrorKey && !this.isAppLocked;
  }

  public get isAppLocked(): boolean {
    return !!this.appService.configurations?.appLocked;
  }

  public get hasTermsOfService(): boolean {
    return !!this.appService.configurations?.hasTermsOfService();
  }

  public get hasPrivacyPolicy(): boolean {
    return !!this.appService.configurations?.hasPrivacyPolicy();
  }

  public get hasAnyLegalDocument(): boolean {
    return this.hasTermsOfService || this.hasPrivacyPolicy;
  }

  public get appLockMessage(): string {
    return (
      this.appService.configurations?.getAppLockMessage(this.appService.currentLanguage) ||
      this.translate.instant('AUTH.APP_LOCKED_TITLE')
    );
  }

  public get guestErrorNotice(): string | null {
    return this.guestErrorKey ? this.translate.instant(this.guestErrorKey) : null;
  }
  public get supportEmail(): string {
    return this.appService.configurations?.supportEmail?.trim() || '';
  }
  public version = env.idea?.app?.version || '1.6.2';

  constructor(
    public appService: AppService,
    private actionSheetCtrl: ActionSheetController,
    private route: ActivatedRoute,
    private router: Router,
    private toastCtrl: ToastController,
    private translate: TranslateService
  ) {}

  public openTermsOfService(): void {
    const url = this.appService.configurations?.termsOfServiceURL;
    if (url && /^https?:\/\//i.test(url.trim())) {
      window.open(url.trim(), '_blank', 'noopener,noreferrer');
    }
  }

  public openPrivacyPolicy(): void {
    const url = this.appService.configurations?.privacyPolicyURL;
    if (url && /^https?:\/\//i.test(url.trim())) {
      window.open(url.trim(), '_blank', 'noopener,noreferrer');
    }
  }

  public async openSupportContact(): Promise<void> {
    const email = this.supportEmail;
    if (!email) return;

    const actionSheet = await this.actionSheetCtrl.create({
      header: this.translate.instant('SUPPORT.TITLE'),
      subHeader: email,
      buttons: [
        {
          text: this.translate.instant('SUPPORT.ACTION_SEND'),
          icon: 'mail-outline',
          handler: () => {
            const appTitle =
              this.appService.configurations?.getAppTitle(this.appService.currentLanguage) ||
              'ESN Poland Finances';
            const contextKey = this.guestErrorKey
              ? 'SUPPORT.SUBJECT_GUEST_INVITE'
              : (this.isAppLocked ? 'SUPPORT.SUBJECT_APP_LOCKED' : 'SUPPORT.SUBJECT_DEFAULT');
            const context = this.translate.instant(contextKey);
            const subject = encodeURIComponent(`[${appTitle}] ${context}`);
            window.location.href = `mailto:${email}?subject=${subject}`;
          }
        },
        {
          text: this.translate.instant('SUPPORT.ACTION_COPY'),
          icon: 'copy-outline',
          handler: () => {
            void copyTextToClipboard(email).then(() => {
              this.showToast('SUPPORT.EMAIL_COPIED', 'success');
            });
          }
        },
        {
          text: this.translate.instant('COMMON.CANCEL'),
          icon: 'close-outline',
          role: 'cancel'
        }
      ]
    });
    await actionSheet.present();
  }

  public ionViewWillEnter(): void {
    if (!this.isHandlingAuthCallback) {
      this.isProcessing = false;
    }
  }

  public async ngOnInit(): Promise<void> {
    await this.appService.init();

    // Check for error parameters (from backend redirects or OAuth provider)
    const queryError = this.route.snapshot.queryParamMap.get('error');
    if (queryError === 'user_suspended') {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('AUTH.USER_SUSPENDED_ERROR'),
        duration: 7000,
        color: 'danger',
        position: 'bottom'
      });
      await toast.present();
    } else if (queryError === 'app_locked') {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('AUTH.APP_LOCKED_NON_ADMIN_ERROR'),
        duration: 5000,
        color: 'warning',
        position: 'bottom'
      });
      await toast.present();
    } else if (queryError) {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('AUTH.LOGIN_FAILED'),
        duration: 5000,
        color: 'danger',
        position: 'bottom'
      });
      await toast.present();
    }

    // Check token from @Input (routed parameter), URL hash fragment (#token=...), or snapshot queryParams
    let hashToken: string | null = null;
    if (typeof window !== 'undefined' && window.location.hash) {
      const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ''));
      hashToken = hashParams.get('token');
      if (hashToken) {
        window.history.replaceState(null, '', window.location.pathname + window.location.search);
      }
    }
    const queryToken = this.token || hashToken || this.route.snapshot.queryParamMap.get('token');
    const guestToken = this.route.snapshot.queryParamMap.get('guestToken');
    const code = this.route.snapshot.queryParamMap.get('code');
    const state = this.route.snapshot.queryParamMap.get('state');

    const stateReturnUrl = this.appService.getReturnUrlFromState(state);
    const queryReturnUrl = this.returnUrl || this.route.snapshot.queryParamMap.get('returnUrl');
    const validReturnUrl =
      this.appService.getValidReturnUrl(stateReturnUrl) ||
      this.appService.getValidReturnUrl(queryReturnUrl);
    if (validReturnUrl) {
      this.appService.setReturnUrl(validReturnUrl);
    }

    if (code) {
      // Dev-only localhost callback bounce (strictly disabled in prod and restricted to loopback)
      const stage = env.stage || env.idea?.api?.stage || 'dev';
      const currentHost = typeof window !== 'undefined' ? window.location.hostname.toLowerCase() : '';
      const isProdHost = currentHost === 'finances.esn.pl' || currentHost === 'finances.esn-poland.link';
      const allowLocalDevBounce = stage !== 'prod' && !isProdHost;
      if (
        allowLocalDevBounce &&
        state &&
        state.startsWith('local:') &&
        typeof window !== 'undefined' &&
        !this.appService.isLocalHost(window.location.hostname)
      ) {
        const raw = state.replace('local:', '');
        const parts = raw.split(':');
        const targetHost = (parts[0] || '').trim().toLowerCase();
        const targetPort = (parts[1] || '').trim();
        const portNum = Number(targetPort);
        const isLoopback = targetHost === 'localhost' || targetHost === '127.0.0.1';
        if (
          isLoopback &&
          /^\d{1,5}$/.test(targetPort) &&
          portNum >= 1 &&
          portNum <= 65535
        ) {
          const localTarget = `${targetHost}:${targetPort}`;
          const verifier = parts[2] || sessionStorage.getItem('oauth_verifier') || '';
          const bounceReturnUrl =
            (parts[4] ? this.appService.getValidReturnUrl(decodeURIComponent(parts.slice(4).join(':'))) : null) ||
            this.returnUrl ||
            this.route.snapshot.queryParamMap.get('returnUrl') ||
            this.appService.getReturnUrl();
          const validBounce = this.appService.getValidReturnUrl(bounceReturnUrl);
          const returnUrlQuery = validBounce ? `&returnUrl=${encodeURIComponent(validBounce)}` : '';
          window.location.href = `http://${localTarget}/auth?code=${encodeURIComponent(code)}&v=${encodeURIComponent(verifier)}&state=${encodeURIComponent(state)}${returnUrlQuery}`;
          return;
        }
      }

      // Verify OAuth CSRF state against sessionStorage before exchanging authorization code
      const expectedState = sessionStorage.getItem('oauth_state');
      sessionStorage.removeItem('oauth_state');
      if (!expectedState || !state || state !== expectedState) {
        console.error('OAuth state mismatch or missing state parameter');
        sessionStorage.removeItem('oauth_verifier');
        sessionStorage.removeItem('oauth_redirect_uri');
        sessionStorage.removeItem('oauth_localhost');
        await this.router.navigate([], { replaceUrl: true, queryParams: {} });
        const toast = await this.toastCtrl.create({
          message: this.translate.instant('AUTH.LOGIN_FAILED'),
          duration: 5000,
          color: 'danger',
          position: 'bottom'
        });
        await toast.present();
        return;
      }

      this.isHandlingAuthCallback = true;
      this.isProcessing = true;
      try {
        const codeVerifier =
          this.route.snapshot.queryParamMap.get('v') ||
          sessionStorage.getItem('oauth_verifier') ||
          undefined;
        let redirectUri = sessionStorage.getItem('oauth_redirect_uri') || undefined;
        if (!redirectUri || (this.appService.isLocalHost() && this.appService.isLocalUrl(redirectUri))) {
          redirectUri = this.appService.getPublicRedirectUri();
        }

        await this.appService.loginWithOAuthCode(code, codeVerifier, redirectUri);
        sessionStorage.removeItem('oauth_verifier');
        sessionStorage.removeItem('oauth_redirect_uri');
        sessionStorage.removeItem('oauth_localhost');
        await this.navigateToReturnUrlOrHome();
        return;
      } catch (err: any) {
        console.error('Failed to process OAuth code authentication', err);
        sessionStorage.removeItem('oauth_verifier');
        sessionStorage.removeItem('oauth_redirect_uri');
        sessionStorage.removeItem('oauth_localhost');
        await this.router.navigate([], { replaceUrl: true, queryParams: {} });

        const rawErr =
          err?.error?.message ||
          err?.error?.error ||
          (typeof err?.error === 'string' ? err.error : '') ||
          err?.message ||
          '';
        const isSuspendedErr = String(rawErr).toLowerCase().includes('suspended');
        const isLockedErr =
          !isSuspendedErr &&
          (err?.status === 403 || String(rawErr).toLowerCase().includes('locked'));

        let errorMsgKey = 'AUTH.LOGIN_FAILED';
        let errorColor = 'danger';
        if (isSuspendedErr) {
          errorMsgKey = 'AUTH.USER_SUSPENDED_ERROR';
          errorColor = 'danger';
        } else if (isLockedErr) {
          errorMsgKey = 'AUTH.APP_LOCKED_NON_ADMIN_ERROR';
          errorColor = 'warning';
        }

        const toast = await this.toastCtrl.create({
          message: this.translate.instant(errorMsgKey),
          duration: isSuspendedErr ? 7000 : 5000,
          color: errorColor,
          position: 'bottom'
        });
        await toast.present();
      } finally {
        this.isHandlingAuthCallback = false;
        this.isProcessing = false;
      }
    } else if (guestToken) {
      this.pendingGuestToken = guestToken;
    } else if (queryToken) {
      this.isHandlingAuthCallback = true;
      this.isProcessing = true;
      try {
        await this.appService.setToken(queryToken);
        await this.navigateToReturnUrlOrHome();
      } catch (err) {
        console.error('Failed to process authentication token', err);
      } finally {
        this.isHandlingAuthCallback = false;
        this.isProcessing = false;
      }
    } else if (this.appService.isAuthenticated) {
      if (!this.appService.realUser?.isAdministrator) {
        const isLocked = await this.appService.checkAppLockForCurrentUser();
        if (isLocked) {
          return;
        }
      }
      await this.navigateToReturnUrlOrHome();
    }
  }

  public get currentLang(): string {
    return this.appService.currentLanguage;
  }

  public setLang(lang: string): void {
    this.appService.setLanguage(lang);
  }

  public async continueGuestLogin(): Promise<void> {
    if (!this.pendingGuestToken || this.isProcessing) return;
    if (this.isAppLocked) return;

    this.isGuestLogin = true;
    this.isProcessing = true;
    try {
      await this.appService.loginWithGuestToken(this.pendingGuestToken);
      const fromState = this.appService.getReturnUrlFromState(this.route.snapshot.queryParamMap.get('state'));
      const fromInput = this.appService.getValidReturnUrl(this.returnUrl);
      const fromQuery = this.appService.getValidReturnUrl(this.route.snapshot.queryParamMap.get('returnUrl'));
      const fromStorage = this.appService.getReturnUrl();
      const resolvedReturnUrl = fromState || fromInput || fromQuery || fromStorage;
      this.appService.clearReturnUrl();
      if (resolvedReturnUrl) {
        try {
          const navigated = await this.router.navigateByUrl(resolvedReturnUrl, { replaceUrl: true });
          if (navigated) return;
        } catch {}
      }
      await this.router.navigate(['/t/requests/submit'], { replaceUrl: true });
      return;
    } catch (err: any) {
      console.error('Failed to process guest authentication', err);
      this.isProcessing = false;
      const rawErr =
        err?.error?.message ||
        err?.error?.error ||
        (typeof err?.error === 'string' ? err.error : '') ||
        err?.message ||
        '';
      const msg = String(rawErr).toLowerCase();

      if (msg.includes('revoked')) {
        this.guestErrorKey = 'AUTH.GUEST_ERROR_REVOKED';
      } else if (msg.includes('expired')) {
        this.guestErrorKey = 'AUTH.GUEST_ERROR_EXPIRED';
      } else if (msg.includes('used') || msg.includes('already')) {
        this.guestErrorKey = 'AUTH.GUEST_ERROR_USED';
      } else if (msg.includes('disabled')) {
        this.guestErrorKey = 'AUTH.GUEST_ERROR_DISABLED';
      } else {
        this.guestErrorKey = 'AUTH.GUEST_ERROR_INVALID';
      }
    }
  }

  public async login(): Promise<void> {
    this.isProcessing = true;
    const queryReturnUrl = this.returnUrl || this.route.snapshot.queryParamMap.get('returnUrl');
    const resolvedReturnUrl =
      this.appService.getValidReturnUrl(queryReturnUrl) ||
      this.appService.getValidReturnUrl();
    if (resolvedReturnUrl) {
      this.appService.setReturnUrl(resolvedReturnUrl);
    }
    try {
      await this.appService.startLoginFlow(resolvedReturnUrl || undefined);
    } catch (err) {
      console.error('Failed to start OAuth login flow', err);
      this.isProcessing = false;
      await this.showToast('AUTH.LOGIN_FAILED', 'danger');
    }
  }

  private async navigateToReturnUrlOrHome(): Promise<void> {
    const fromState = this.appService.getReturnUrlFromState(this.route.snapshot.queryParamMap.get('state'));
    const fromInput = this.appService.getValidReturnUrl(this.returnUrl);
    const fromQuery = this.appService.getValidReturnUrl(this.route.snapshot.queryParamMap.get('returnUrl'));
    const fromStorage = this.appService.getReturnUrl();

    const returnUrl = fromState || fromInput || fromQuery || fromStorage;

    this.appService.clearReturnUrl();

    if (returnUrl) {
      try {
        const navigated = await this.router.navigateByUrl(returnUrl, { replaceUrl: true });
        if (navigated) {
          return;
        }
      } catch (err) {
        console.warn('Failed to navigate to returnUrl:', returnUrl, err);
      }
    }

    await this.router.navigate(['/'], { replaceUrl: true });
  }

  private async showToast(messageKey: string, color: string): Promise<void> {
    const msg = this.translate.instant(messageKey);
    const toast = await this.toastCtrl.create({
      message: msg && msg !== messageKey ? msg : messageKey,
      duration: 3000,
      position: 'bottom',
      color
    });
    await toast.present();
  }
}
