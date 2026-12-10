import { Injectable } from '@angular/core';
import { IDEAApiService } from '@idea-ionic/common';
import { User, UserDefaultBankDetails } from '@models/user.model';

@Injectable({ providedIn: 'root' })
export class UsersService {
  constructor(private api: IDEAApiService) {}

  /**
   * Get list of users with optional search, role assignments, guests, or access statistics mode.
   */
  async getAll(options?: {
    search?: string;
    roleAssignments?: boolean;
    includeGuests?: boolean;
    accessStatistics?: boolean;
    limit?: number;
  }): Promise<User[]> {
    const params: Record<string, string> = {};
    if (options?.search) params['search'] = options.search;
    if (options?.roleAssignments) params['roleAssignments'] = 'true';
    if (options?.includeGuests) params['includeGuests'] = 'true';
    if (options?.accessStatistics) params['accessStatistics'] = 'true';
    if (options?.limit && options.limit > 0) params['limit'] = String(Math.floor(options.limit));

    try {
      const rawUsers: any[] = await this.api.getResource('users', { params });
      return (rawUsers || []).map(u => new User(u));
    } catch {
      return [];
    }
  }

  /**
   * Get single user by ID.
   */
  async getById(userId: string): Promise<User | null> {
    try {
      const raw = await this.api.getResource(['users', encodeURIComponent(userId.toLowerCase())]);
      return raw ? new User(raw) : null;
    } catch {
      return null;
    }
  }

  /**
   * Update automatic email notifications preferences for user.
   */
  async updateNotificationPreferences(
    userId: string,
    disabledEmailNotifications?: string[],
    enabledEmailNotifications?: string[]
  ): Promise<User | null> {
    try {
      const body: any = {};
      if (disabledEmailNotifications !== undefined) {
        body.disabledEmailNotifications = disabledEmailNotifications;
      }
      if (enabledEmailNotifications !== undefined) {
        body.enabledEmailNotifications = enabledEmailNotifications;
      }
      const raw = await this.api.patchResource(['users', encodeURIComponent(userId.toLowerCase())], {
        body
      });
      return raw ? new User(raw) : null;
    } catch (err) {
      console.error('Failed to update user notification preferences', err);
      throw err;
    }
  }

  /**
   * Update primary section/country preferences for user.
   */
  async updateOrigin(
    userId: string,
    data: { sectionCode?: string; section?: string; country?: string; primarySectionChosen?: boolean }
  ): Promise<User | null> {
    try {
      const raw = await this.api.patchResource(['users', encodeURIComponent(userId.toLowerCase())], {
        body: data
      });
      return raw ? new User(raw) : null;
    } catch (err) {
      console.error('Failed to update user origin preferences', err);
      throw err;
    }
  }

  /**
   * Update default payout bank details for user.
   */
  async updateDefaultBankDetails(
    userId: string,
    defaultBankDetails: UserDefaultBankDetails | null
  ): Promise<User | null> {
    try {
      const raw = await this.api.patchResource(['users', encodeURIComponent(userId.toLowerCase())], {
        body: { defaultBankDetails }
      });
      return raw ? new User(raw) : null;
    } catch (err) {
      console.error('Failed to update user default bank details', err);
      throw err;
    }
  }
}
