import { Component, Input, OnInit } from '@angular/core';
import { LoadingController, ModalController, ToastController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import { Configurations, FinancialRequestType, GuestInvitation } from '@models/configurations.model';
import { environment as env } from '@env';
import { AppService } from '@app/app.service';
import { ConfigurationsService } from './configurations.service';
import { parseLocaleNumber } from '@app/utils/number-utils';
import { copyTextToClipboard } from '@app/utils/clipboard-utils';

@Component({
  selector: 'app-guest-invite-modal',
  templateUrl: './guestInviteModal.component.html',
  styleUrls: ['./guestInviteModal.component.scss']
})
export class GuestInviteModalComponent implements OnInit {
  @Input() configurations!: Configurations;
  @Input() existingInvite?: GuestInvitation;
  @Input() isEditMode = false;

  public guestName = '';
  public guestEmail = '';
  public purpose = '';
  public position = '';
  public defaultSourceOfFunding = '';
  public maxAmount?: any;
  public expirationOption: '7' | '14' | '30' | 'custom' = '14';
  public customExpirationDate = '';
  public isMultiUse = false;
  public customizeInstructions = false;
  public customInstructionsEn = '';
  public customInstructionsPl = '';

  public allowedTypesMap: Record<FinancialRequestType, boolean> = {
    INVOICE_REIMBURSEMENT: true,
    DELEGATION_SETTLEMENT: true,
    INVOICE_TO_PAY: false,
    ADVANCE_PAYMENT: false
  };

  public readonly availableRequestTypes: FinancialRequestType[] = [
    'INVOICE_REIMBURSEMENT',
    'DELEGATION_SETTLEMENT',
    'INVOICE_TO_PAY',
    'ADVANCE_PAYMENT'
  ];

  public createdInvitation?: GuestInvitation;
  public createdGuestToken?: string;
  public updatedConfigurations?: Configurations;
  public generatedLink = '';
  public isCreatedStep = false;

  public emailGuestOnDone = true;
  public guestEmailLang: 'pl' | 'en' = 'pl';
  public customizeEmail = false;
  public guestEmailSubject = '';
  public guestEmailMessage = '';

  constructor(
    private modalCtrl: ModalController,
    private toastCtrl: ToastController,
    private loadingCtrl: LoadingController,
    private translate: TranslateService,
    private configurationsService: ConfigurationsService,
    public app: AppService
  ) {}

  ngOnInit(): void {
    if (this.isEditMode && this.existingInvite) {
      this.guestName = this.existingInvite.guestName || '';
      this.guestEmail = this.existingInvite.guestEmail || '';
      this.purpose = this.existingInvite.purpose || '';
      this.position = this.existingInvite.position || '';
      this.defaultSourceOfFunding = this.existingInvite.defaultSourceOfFunding || '';
      this.maxAmount = this.existingInvite.maxAmount;
      this.isMultiUse = Boolean(this.existingInvite.isMultiUse);

      const allowed = this.existingInvite.allowedRequestTypes || [];
      for (const t of this.availableRequestTypes) {
        this.allowedTypesMap[t] = allowed.includes(t);
      }

      if (this.existingInvite.instructions) {
        this.customizeInstructions = true;
        this.customInstructionsEn = this.existingInvite.instructions.en || '';
        this.customInstructionsPl = this.existingInvite.instructions.pl || '';
      } else {
        this.customInstructionsEn = this.configurations?.guestAccessInstructions?.en || '';
        this.customInstructionsPl = this.configurations?.guestAccessInstructions?.pl || '';
      }

      this.expirationOption = 'custom';
      this.customExpirationDate = this.existingInvite.expiresAt ? this.existingInvite.expiresAt.substring(0, 10) : '';
      return;
    }

    if (this.app.isLanguageForced()) {
      this.guestEmailLang = (this.app.getForcedLanguage() as 'en' | 'pl') || 'en';
    } else {
      this.guestEmailLang = this.translate.currentLang === 'en' ? 'en' : 'pl';
    }

    if (this.existingInvite) {
      this.createdInvitation = this.existingInvite;
      this.generatedLink = this.buildGuestLink(this.existingInvite.id);
      this.isCreatedStep = true;
      this.initDefaultEmailText();
      return;
    }

    const defaultDays = this.configurations?.guestAccessDefaultExpirationDays || 14;
    if (defaultDays === 7 || defaultDays === 14 || defaultDays === 30) {
      this.expirationOption = String(defaultDays) as any;
    } else {
      this.expirationOption = 'custom';
      const target = new Date();
      target.setDate(target.getDate() + defaultDays);
      this.customExpirationDate = target.toISOString().substring(0, 10);
    }

    const allowed = this.configurations?.guestAccessAllowedRequestTypes || [
      'INVOICE_REIMBURSEMENT',
      'DELEGATION_SETTLEMENT'
    ];
    for (const t of this.availableRequestTypes) {
      this.allowedTypesMap[t] = allowed.includes(t);
    }

    this.customInstructionsEn = this.configurations?.guestAccessInstructions?.en || '';
    this.customInstructionsPl = this.configurations?.guestAccessInstructions?.pl || '';
  }

  public get isValid(): boolean {
    if (!this.guestName?.trim()) return false;
    if (!this.guestEmail?.trim() || !this.guestEmail.includes('@')) return false;
    if (this.configurations?.guestAccessRequirePurpose && !this.purpose?.trim()) return false;
    const hasAnyType = Object.values(this.allowedTypesMap).some(v => v);
    if (!hasAnyType) return false;
    if (this.expirationOption === 'custom' && !this.customExpirationDate) return false;
    return true;
  }

  public async generate(): Promise<void> {
    if (!this.isValid) return;

    let expiresAt: string;
    if (this.expirationOption === 'custom') {
      const expDate = new Date(this.customExpirationDate);
      expDate.setHours(23, 59, 59, 999);
      expiresAt = expDate.toISOString();
    } else {
      const days = Number(this.expirationOption);
      const d = new Date();
      d.setDate(d.getDate() + days);
      d.setHours(23, 59, 59, 999);
      expiresAt = d.toISOString();
    }

    const selectedTypes = this.availableRequestTypes.filter(t => this.allowedTypesMap[t]);

    const instructions =
      this.customizeInstructions && (this.customInstructionsEn.trim() || this.customInstructionsPl.trim())
        ? {
            en: this.customInstructionsEn.trim(),
            pl: this.customInstructionsPl.trim()
          }
        : undefined;

    if (this.isEditMode && this.existingInvite) {
      const updatedInvite: GuestInvitation = {
        ...this.existingInvite,
        guestName: this.guestName.trim(),
        guestEmail: this.guestEmail.trim().toLowerCase(),
        purpose: this.purpose.trim(),
        position: this.position.trim() || undefined,
        allowedRequestTypes: selectedTypes,
        defaultSourceOfFunding: this.defaultSourceOfFunding.trim() || undefined,
        maxAmount: parseLocaleNumber(this.maxAmount) && (parseLocaleNumber(this.maxAmount)! > 0) ? parseLocaleNumber(this.maxAmount) : undefined,
        instructions,
        expiresAt,
        isMultiUse: this.isMultiUse
      };
      this.modalCtrl.dismiss({ invitation: updatedInvite, isEdit: true });
      return;
    }

    const loading = await this.loadingCtrl.create({
      message: this.translate.instant('COMMON.LOADING')
    });
    await loading.present();
    try {
      const created = await this.configurationsService.createGuestInvitation({
        guestName: this.guestName.trim(),
        guestEmail: this.guestEmail.trim().toLowerCase(),
        purpose: this.purpose.trim(),
        position: this.position.trim() || undefined,
        allowedRequestTypes: selectedTypes,
        defaultSourceOfFunding: this.defaultSourceOfFunding.trim() || undefined,
        maxAmount:
          parseLocaleNumber(this.maxAmount) && parseLocaleNumber(this.maxAmount)! > 0
            ? parseLocaleNumber(this.maxAmount)
            : undefined,
        instructions,
        expiresAt,
        isMultiUse: this.isMultiUse
      });
      this.createdInvitation = created.invitation;
      this.createdGuestToken = created.guestToken;
      this.updatedConfigurations = created.configurations;
      this.generatedLink = this.buildGuestLink(created.guestToken);
      this.isCreatedStep = true;
      this.initDefaultEmailText();
    } catch (err) {
      console.error('Failed to create guest invitation', err);
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('COMMON.OPERATION_FAILED'),
        duration: 3500,
        color: 'danger',
        position: 'bottom'
      });
      await toast.present();
    } finally {
      await loading.dismiss();
    }
  }

  public buildGuestLink(tokenId: string): string {
    const origin =
      typeof window !== 'undefined' && window.location?.origin
        ? window.location.origin
        : `https://${env.parameters.apiDomain.replace(/^api\./, '')}`;
    return `${origin}/auth?guestToken=${encodeURIComponent(tokenId)}`;
  }

  public async copyLink(): Promise<void> {
    if (!this.generatedLink) return;
    if (await copyTextToClipboard(this.generatedLink)) {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('CONFIGURATIONS.LINK_COPIED'),
        duration: 2500,
        color: 'success',
        position: 'bottom'
      });
      await toast.present();
    }
  }

  public async copyEmailTemplate(): Promise<void> {
    if (!this.createdInvitation) return;
    const expiresFormatted = this.app.formatDate(this.createdInvitation.expiresAt);
    const template = this.translate.instant('CONFIGURATIONS.GUEST_INVITE_EMAIL_BODY', {
      name: this.createdInvitation.guestName,
      purpose: this.createdInvitation.purpose,
      link: this.generatedLink,
      expiresAt: expiresFormatted
    });

    if (await copyTextToClipboard(template)) {
      const toast = await this.toastCtrl.create({
        message: this.translate.instant('CONFIGURATIONS.EMAIL_TEMPLATE_COPIED'),
        duration: 2500,
        color: 'success',
        position: 'bottom'
      });
      await toast.present();
    }
  }

  public initDefaultEmailText(): void {
    if (!this.createdInvitation) return;
    const expiresFormatted = this.app.formatDate(this.createdInvitation.expiresAt);

    if (this.guestEmailLang === 'pl') {
      this.guestEmailSubject = 'Zaproszenie do złożenia wniosku finansowego (ESN Polska)';
      this.guestEmailMessage = `Dzień dobry ${this.createdInvitation.guestName},\n\nZostałeś/aś zaproszony/a do złożenia wniosku o zwrot kosztów w ramach „${this.createdInvitation.purpose}” w Internetowym Systemie Finansowym Związku stowarzyszeń ESN Polska.\n\nAby złożyć wniosek, przejdź pod poniższy bezpieczny link:\n${this.generatedLink}\n\nLink jest ważny do ${expiresFormatted}.\n\nZ poważaniem,\nZespół Finansowy ESN Polska`;
    } else {
      this.guestEmailSubject = 'Invitation to submit financial request (ESN Poland)';
      this.guestEmailMessage = `Hello ${this.createdInvitation.guestName},\n\nYou have been invited to submit your reimbursement request for "${this.createdInvitation.purpose}" through the Online Financial System of the ESN Poland Federation.\n\nPlease use the following secure link to submit your reimbursement:\n${this.generatedLink}\n\nThis link is valid until ${expiresFormatted}.\n\nBest regards,\nESN Poland Federation Finance Team`;
    }
  }

  public onGuestLangChange(): void {
    this.initDefaultEmailText();
  }

  public async dismiss(): Promise<void> {
    if (this.emailGuestOnDone && this.createdInvitation) {
      const loading = await this.loadingCtrl.create({
        message: this.translate.instant('COMMON.SENDING')
      });
      await loading.present();
      try {
        const res = await this.configurationsService.sendGuestInvitationEmail({
          inviteId: this.createdInvitation.id,
          guestToken: this.createdGuestToken,
          lang: this.guestEmailLang,
          subject: this.customizeEmail && this.guestEmailSubject.trim() ? this.guestEmailSubject.trim() : undefined,
          content:
            this.customizeEmail && this.guestEmailMessage.trim()
              ? this.escapeHtml(this.guestEmailMessage.trim()).replace(/\n/g, '<br />')
              : undefined
        });
        if (res?.guestToken) {
          this.createdGuestToken = res.guestToken;
          this.generatedLink = this.buildGuestLink(res.guestToken);
        }
        if (res?.configurations) {
          this.updatedConfigurations = res.configurations;
        }

        const toast = await this.toastCtrl.create({
          message: this.translate.instant('CONFIGURATIONS.GUEST_EMAIL_SENT', {
            email: this.createdInvitation.guestEmail
          }),
          duration: 3500,
          color: 'success',
          position: 'bottom'
        });
        await toast.present();
      } catch (err: any) {
        console.error('Failed to send guest invitation email', err);
        const toast = await this.toastCtrl.create({
          message: this.translate.instant('CONFIGURATIONS.GUEST_EMAIL_FAILED'),
          duration: 4000,
          color: 'danger',
          position: 'bottom'
        });
        await toast.present();
      } finally {
        await loading.dismiss();
      }
    }

    this.modalCtrl.dismiss({
      invitation: this.createdInvitation,
      configurations: this.updatedConfigurations,
      alreadySaved: true
    });
  }

  private escapeHtml(str: string): string {
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  public close(): void {
    if (this.isCreatedStep && this.updatedConfigurations) {
      this.modalCtrl.dismiss({
        invitation: this.createdInvitation,
        configurations: this.updatedConfigurations,
        alreadySaved: true
      });
      return;
    }
    this.modalCtrl.dismiss();
  }
}
