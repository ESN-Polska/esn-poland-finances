import { Injectable } from '@angular/core';
import { IDEAApiService } from '@idea-ionic/common';
import { Configurations, EmailTemplates, GuestInvitation } from '@models/configurations.model';
import {
  setDefaultAppOrganisationName,
  setDefaultExportFooterOrganisationName,
  setDefaultExportOrganisationName,
  setDefaultExportOrganisationNip,
  setDefaultExportPdfFooterMode
} from '../finances/subtabs/budget/budget-export.util';

@Injectable({ providedIn: 'root' })
export class ConfigurationsService {
  constructor(private api: IDEAApiService) {}

  private hydrateConfigurations(raw: any): Configurations {
    const cfg = new Configurations(raw);
    (cfg as any)._hasRoleDefinitions = Boolean(
      raw && typeof raw === 'object' && ('administratorsIds' in raw || 'customRoles' in raw)
    );
    setDefaultExportOrganisationName(cfg.financesConfig?.budgetOrganisationName);
    setDefaultAppOrganisationName(cfg.exportOrganisationName);
    setDefaultExportOrganisationNip(cfg.exportOrganisationNip || '');
    setDefaultExportPdfFooterMode(cfg.exportPdfFooterMode || 'PAGE_NUMBERS');
    setDefaultExportFooterOrganisationName(cfg.exportFooterOrganisationName);
    return cfg;
  }

  /**
   * Load the platform configurations from the backend.
   */
  async get(): Promise<Configurations> {
    const raw = await this.api.getResource('configurations');
    return this.hydrateConfigurations(raw);
  }

  /**
   * Update the platform configurations.
   */
  async update(configurations: Configurations): Promise<Configurations> {
    const raw = await this.api.putResource('configurations', { body: configurations });
    return this.hydrateConfigurations(raw);
  }

  /**
   * Set a new email template.
   */
  async setEmailTemplate(template: EmailTemplates, subject: string, content: string): Promise<void> {
    const action = 'SET_EMAIL_TEMPLATE';
    await this.api.patchResource('configurations', { body: { action, template, subject, content } });
  }

  /**
   * Reset the email template to stock default.
   */
  async resetEmailTemplate(template: EmailTemplates): Promise<void> {
    const action = 'RESET_EMAIL_TEMPLATE';
    await this.api.patchResource('configurations', { body: { action, template } });
  }

  /**
   * Reset all email templates to stock defaults.
   */
  async resetAllEmailTemplates(): Promise<void> {
    const action = 'RESET_ALL_EMAIL_TEMPLATES';
    await this.api.patchResource('configurations', { body: { action } });
  }

  /**
   * Get the email template subject and HTML content.
   */
  async getEmailTemplate(template: EmailTemplates): Promise<{ subject: string; content: string }> {
    const action = 'GET_EMAIL_TEMPLATE';
    return await this.api.patchResource('configurations', { body: { action, template } });
  }

  /**
   * Send a test email to the current administrator.
   */
  async testEmailTemplate(template: EmailTemplates): Promise<void> {
    const action = 'TEST_EMAIL_TEMPLATE';
    return await this.api.patchResource('configurations', { body: { action, template } });
  }

  /**
   * Create a new guest invitation with a server-generated cryptographic token (returned once).
   */
  async createGuestInvitation(
    invitation: Partial<GuestInvitation>
  ): Promise<{ invitation: GuestInvitation; guestToken: string; configurations: Configurations }> {
    const res = await this.api.patchResource('configurations', {
      body: { action: 'CREATE_GUEST_INVITATION', invitation }
    });
    return {
      invitation: res.invitation,
      guestToken: res.guestToken,
      configurations: this.hydrateConfigurations(res.configurations)
    };
  }

  /**
   * Rotate the secret login token for an existing active guest invitation (returned once).
   */
  async regenerateGuestInvitationToken(
    inviteId: string
  ): Promise<{ invitation: GuestInvitation; guestToken: string; configurations: Configurations }> {
    const res = await this.api.patchResource('configurations', {
      body: { action: 'REGENERATE_GUEST_INVITATION_TOKEN', inviteId }
    });
    return {
      invitation: res.invitation,
      guestToken: res.guestToken,
      configurations: this.hydrateConfigurations(res.configurations)
    };
  }

  /**
   * Send a guest invitation email directly.
   */
  async sendGuestInvitationEmail(params: {
    inviteId: string;
    guestToken?: string;
    lang?: 'pl' | 'en';
    subject?: string;
    content?: string;
  }): Promise<{ success: boolean; message?: string; guestToken?: string; configurations?: Configurations }> {
    const action = 'SEND_GUEST_INVITATION_EMAIL';
    const res = await this.api.patchResource('configurations', { body: { action, ...params } });
    return {
      ...res,
      ...(res?.configurations ? { configurations: this.hydrateConfigurations(res.configurations) } : {})
    };
  }
}

