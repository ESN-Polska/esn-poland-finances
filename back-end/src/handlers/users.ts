import { DynamoDB, HandledError, ResourceController } from 'idea-aws';
import { AppPermission, Configurations } from '../models/configurations.model';
import { User } from '../models/user.model';
import { findCountryMatch, getCountriesLibrary } from '../services/esnCountries';

const DDB_TABLES = {
  users: process.env.DDB_TABLE_users,
  configurations: process.env.DDB_TABLE_configurations
};
const ddb = new DynamoDB();

export const handler = (ev: any, _: any, cb: any): Promise<void> => new UsersRC(ev, cb).handleRequest();

class UsersRC extends ResourceController {
  callerUser: User;
  configurations: Configurations = new Configurations({ PK: Configurations.PK });
  targetUser: any;
  targetUserFromDb = false;
  isSelfRequest = false;

  constructor(event: any, callback: any) {
    super(event, callback, { resourceId: 'userId' });
    this.callerUser = event.requestContext?.authorizer?.lambda?.user
      ? new User(event.requestContext.authorizer.lambda.user)
      : (null as any);
  }

  private isCallerSelf(identifier?: string): boolean {
    if (!identifier || !this.callerUser) return false;
    const clean = String(identifier).toLowerCase();
    return (
      this.callerUser.userId?.toLowerCase() === clean ||
      this.callerUser.nickname?.toLowerCase() === clean ||
      this.callerUser.preferredUsername?.toLowerCase() === clean
    );
  }

  private async touchUserLastAccessed(userRecord: any, force = false): Promise<void> {
    if (!DDB_TABLES.users || !userRecord?.userId) return;
    const nowMs = Date.now();
    const prevMs = userRecord.lastAccessedAt ? new Date(userRecord.lastAccessedAt).getTime() : 0;
    if (!force && prevMs && !Number.isNaN(prevMs) && nowMs - prevMs < 60_000) {
      return;
    }

    const nowIso = new Date(nowMs).toISOString();
    try {
      await ddb.update({
        TableName: DDB_TABLES.users,
        Key: { userId: userRecord.userId },
        UpdateExpression: 'SET lastAccessedAt = :now',
        ConditionExpression: 'attribute_exists(userId)',
        ExpressionAttributeValues: { ':now': nowIso }
      });
      userRecord.lastAccessedAt = nowIso;
    } catch (err) {
      this.logger?.warn?.('Failed to update user lastAccessedAt', { userId: userRecord.userId, err });
    }

    if (userRecord.isGuest && userRecord.guestInvitationId && DDB_TABLES.configurations) {
      try {
        const configData = await ddb.get({
          TableName: DDB_TABLES.configurations,
          Key: { PK: Configurations.PK }
        });
        if (configData) {
          const configurations = new Configurations(configData);
          const invTarget = (configurations.guestInvitations || []).find(
            i => i.id === userRecord.guestInvitationId
          );
          if (invTarget) {
            const prevInvMs = invTarget.lastAccessedAt ? new Date(invTarget.lastAccessedAt).getTime() : 0;
            if (force || !prevInvMs || Number.isNaN(prevInvMs) || nowMs - prevInvMs >= 60_000) {
              invTarget.lastAccessedAt = nowIso;
              await ddb.put({
                TableName: DDB_TABLES.configurations,
                Item: JSON.parse(JSON.stringify(configurations))
              });
            }
          }
        }
      } catch (err) {
        this.logger?.warn?.('Failed to update guest invitation lastAccessedAt', {
          invitationId: userRecord.guestInvitationId,
          err
        });
      }
    }
  }

  protected async checkAuthBeforeRequest(): Promise<void> {
    if (!this.callerUser) throw new HandledError('Unauthorized');

    if (DDB_TABLES.configurations) {
      try {
        const configData = await ddb.get({
          TableName: DDB_TABLES.configurations,
          Key: { PK: Configurations.PK }
        });
        if (configData) {
          this.configurations = new Configurations(configData);
          User.applyConfigurationPermissions(this.callerUser, this.configurations);
        }
      } catch {
        // Keep token-evaluated permissions if config lookup fails
      }
    }

    if (!this.resourceId) {
      if (this.callerUser.isGuest || !this.canListUsers()) {
        this.returnStatusCode = 403;
        throw new HandledError('Forbidden: insufficient permissions to list users');
      }
      return;
    }

    const userId = this.resourceId.toLowerCase();
    const isSelf = this.isCallerSelf(userId);
    this.targetUserFromDb = false;
    this.isSelfRequest = isSelf;
    try {
      if (DDB_TABLES.users) {
        this.targetUser = await ddb.get({ TableName: DDB_TABLES.users, Key: { userId } }).catch(() => null);
        if (!this.targetUser) {
          const nickItems = await ddb.scan({
            TableName: DDB_TABLES.users,
            FilterExpression: '#nick = :n OR #pref = :n',
            ExpressionAttributeNames: { '#nick': 'nickname', '#pref': 'preferredUsername' },
            ExpressionAttributeValues: { ':n': userId }
          }).catch(() => null);
          if (nickItems && nickItems.length > 0) {
            this.targetUser = nickItems[0];
          }
        }
      }
      if (this.targetUser) {
        this.targetUserFromDb = true;
        this.isSelfRequest =
          isSelf ||
          this.isCallerSelf(this.targetUser.userId) ||
          this.isCallerSelf(this.targetUser.nickname) ||
          this.isCallerSelf(this.targetUser.preferredUsername);
      } else {
        if (isSelf) {
          this.targetUser = JSON.parse(JSON.stringify(this.callerUser));
          this.targetUser.userId = this.callerUser.userId;
        } else {
          throw new HandledError('User not found');
        }
      }
    } catch {
      if (isSelf) {
        this.targetUser = JSON.parse(JSON.stringify(this.callerUser));
        this.targetUser.userId = this.callerUser.userId;
      } else {
        throw new HandledError('User not found');
      }
    }
  }

  private canListUsers(): boolean {
    if (!this.callerUser || this.callerUser.isGuest) return false;
    return Boolean(
      this.callerUser.isAdministrator ||
        this.callerUser.isManager ||
        this.callerUser.isAuditor ||
        this.callerUser.hasPermission(AppPermission.CONFIGURATIONS.USERS) ||
        this.callerUser.hasPermission(AppPermission.CONFIGURATIONS.ROLES) ||
        this.callerUser.hasPermission(AppPermission.CONFIGURATIONS.GUESTS) ||
        this.callerUser.hasPermission(AppPermission.HOME.STATISTICS) ||
        this.callerUser.hasPermission(AppPermission.REQUESTS.VIEW_ALL) ||
        this.callerUser.hasPermission(AppPermission.REQUESTS.MANAGE) ||
        this.callerUser.hasPermission(AppPermission.REQUESTS.PAYOUTS) ||
        this.callerUser.hasPermission(AppPermission.FINANCES.PARENT) ||
        this.callerUser.hasPermission(AppPermission.FINANCES.VIEW) ||
        this.callerUser.hasPermission(AppPermission.FINANCES.MANAGE) ||
        this.callerUser.hasPermission(AppPermission.FINANCES.SUB_BUDGETS)
    );
  }

  private canReadOtherUserDetails(): boolean {
    if (!this.callerUser || this.callerUser.isGuest) return false;
    return Boolean(
      this.callerUser.isAdministrator ||
        this.callerUser.isManager ||
        this.callerUser.isAuditor ||
        this.callerUser.hasPermission(AppPermission.CONFIGURATIONS.USERS) ||
        this.callerUser.hasPermission(AppPermission.CONFIGURATIONS.ROLES) ||
        this.callerUser.hasPermission(AppPermission.HOME.STATISTICS) ||
        this.callerUser.hasPermission(AppPermission.REQUESTS.VIEW_ALL) ||
        this.callerUser.hasPermission(AppPermission.REQUESTS.MANAGE) ||
        this.callerUser.hasPermission(AppPermission.REQUESTS.PAYOUTS) ||
        this.callerUser.hasPermission(AppPermission.FINANCES.PARENT) ||
        this.callerUser.hasPermission(AppPermission.FINANCES.VIEW) ||
        this.callerUser.hasPermission(AppPermission.FINANCES.MANAGE)
    );
  }

  private sanitizeUserForOutput(rawUser: any, includeBankDetails: boolean): any {
    if (!rawUser || typeof rawUser !== 'object') return rawUser;
    const cloned = JSON.parse(JSON.stringify(rawUser));
    if (!includeBankDetails) {
      delete cloned.defaultBankDetails;
    }
    return cloned;
  }

  protected async getResource(): Promise<any> {
    if (!this.isSelfRequest && !this.canReadOtherUserDetails()) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden: you can only view your own profile');
    }
    if (this.isSelfRequest && this.targetUserFromDb) {
      await this.touchUserLastAccessed(this.targetUser);
    }
    const includeBankDetails = Boolean(
      this.isSelfRequest ||
        this.callerUser.isAdministrator ||
        this.callerUser.hasPermission(AppPermission.CONFIGURATIONS.USERS) ||
        this.callerUser.hasPermission(AppPermission.REQUESTS.PAYOUTS)
    );
    return this.sanitizeUserForOutput(this.targetUser, includeBankDetails);
  }

  protected async patchResource(): Promise<any> {
    const userId = this.resourceId?.toLowerCase();
    if (!userId) throw new HandledError('Missing userId parameter');

    const isSelf = this.isSelfRequest || this.isCallerSelf(userId);
    const isAdmin = this.callerUser.isAdministrator;

    if (!isSelf && !isAdmin) {
      this.returnStatusCode = 403;
      throw new HandledError('Forbidden: you can only update your own profile');
    }

    if (!DDB_TABLES.users) {
      throw new HandledError('Users database table is not configured');
    }

    let userRecord = this.targetUser;
    if (!userRecord) {
      userRecord = await ddb.get({ TableName: DDB_TABLES.users, Key: { userId } });
    }
    if (!userRecord) {
      userRecord = JSON.parse(JSON.stringify(this.callerUser));
      userRecord.userId = userId;
    }

    if (this.body?.disabledEmailNotifications !== undefined) {
      if (!Array.isArray(this.body.disabledEmailNotifications)) {
        throw new HandledError('disabledEmailNotifications must be an array of strings');
      }
      const rawList = this.body.disabledEmailNotifications;
      const sanitized = Array.from(
        new Set(
          rawList
            .filter((item: any) => typeof item === 'string' && item.trim().length > 0)
            .map((item: string) => item.trim())
        )
      );
      userRecord.disabledEmailNotifications = sanitized;
    }

    if (this.body?.enabledEmailNotifications !== undefined) {
      if (!Array.isArray(this.body.enabledEmailNotifications)) {
        throw new HandledError('enabledEmailNotifications must be an array of strings');
      }
      const rawList = this.body.enabledEmailNotifications;
      const sanitized = Array.from(
        new Set(
          rawList
            .filter((item: any) => typeof item === 'string' && item.trim().length > 0)
            .map((item: string) => item.trim())
        )
      );
      userRecord.enabledEmailNotifications = sanitized;
    }

    // Update primary section
    if (this.body?.sectionCode !== undefined || this.body?.section !== undefined) {
      userRecord.primarySectionChosen = true;
      const targetCode = String(this.body.sectionCode || '').trim();
      const targetName = String(this.body.section || '').trim();
      const availableSections: any[] = userRecord.availableSections || [];

      if (availableSections.length > 0) {
        const match = availableSections.find(
          (s: any) =>
            (targetCode && String(s.code || '').toLowerCase() === targetCode.toLowerCase()) ||
            (targetName && String(s.name || '').toLowerCase() === targetName.toLowerCase())
        );
        if (!match && !isAdmin) {
          throw new HandledError('Selected section is not among your available sections');
        }
        if (match) {
          userRecord.sectionCode = match.code || '';
          userRecord.section = match.name || '';
        } else if (isAdmin) {
          userRecord.sectionCode = targetCode;
          userRecord.section = targetName;
        }
      } else if (isAdmin) {
        userRecord.sectionCode = targetCode;
        userRecord.section = targetName;
      }

      // If country not explicitly passed, align country with this section's prefix
      if (this.body?.country === undefined && userRecord.sectionCode) {
        const prefix = String(userRecord.sectionCode).split('-')[0]?.toUpperCase().trim();
        let availableCountries: any[] = userRecord.availableCountries || [];
        if (prefix) {
          let matchedCountry = findCountryMatch(prefix, availableCountries);
          if (!matchedCountry) {
            const library = await getCountriesLibrary();
            matchedCountry = findCountryMatch(prefix, library);
            if (matchedCountry) {
              if (!availableCountries.some((c: any) => c.code === matchedCountry?.code)) {
                availableCountries.push(matchedCountry);
                userRecord.availableCountries = availableCountries;
              }
            }
          }
          if (matchedCountry) {
            userRecord.country = matchedCountry.name || matchedCountry.code;
          }
        }
      }
    }

    // Update primary country
    if (this.body?.country !== undefined) {
      const targetCountry = String(this.body.country || '').trim();
      const availableCountries: any[] = userRecord.availableCountries || [];

      if (availableCountries.length > 0) {
        const match = availableCountries.find(
          (c: any) =>
            (c.name && String(c.name || '').toLowerCase() === targetCountry.toLowerCase()) ||
            (c.code && String(c.code || '').toLowerCase() === targetCountry.toLowerCase())
        );
        if (!match && !isAdmin) {
          throw new HandledError('Selected country is not among your available countries');
        }
        if (match) {
          userRecord.country = match.name || match.code || targetCountry;
        } else if (isAdmin) {
          userRecord.country = targetCountry;
        }
      } else if (isAdmin) {
        userRecord.country = targetCountry;
      }
    }

    if (this.body?.primarySectionChosen !== undefined) {
      userRecord.primarySectionChosen = !!this.body.primarySectionChosen;
    }

    if (this.body?.defaultBankDetails !== undefined) {
      if (this.body.defaultBankDetails === null) {
        delete userRecord.defaultBankDetails;
      } else if (typeof this.body.defaultBankDetails === 'object') {
        const cleanAccount = (acc: any) => {
          if (!acc || typeof acc !== 'object') return undefined;
          const cleaned: any = {};
          if (acc.accountHolderName !== undefined && String(acc.accountHolderName || '').trim()) {
            cleaned.accountHolderName = String(acc.accountHolderName).trim();
          }
          if (acc.accountHolderAddress !== undefined && String(acc.accountHolderAddress || '').trim()) {
            cleaned.accountHolderAddress = String(acc.accountHolderAddress).trim();
          }
          if (acc.iban !== undefined && String(acc.iban || '').trim()) {
            cleaned.iban = String(acc.iban).replace(/\s+/g, '').toUpperCase();
          }
          if (acc.swiftBic !== undefined && String(acc.swiftBic || '').trim()) {
            cleaned.swiftBic = String(acc.swiftBic).trim().toUpperCase();
          }
          if (acc.accountType === 'DOMESTIC' || acc.accountType === 'INTERNATIONAL') {
            cleaned.accountType = acc.accountType;
          } else if (cleaned.iban) {
            cleaned.accountType = (cleaned.swiftBic || (/^[A-Za-z]{2}/.test(cleaned.iban) && !cleaned.iban.startsWith('PL')))
              ? 'INTERNATIONAL'
              : 'DOMESTIC';
          }
          if (cleaned.accountType === 'DOMESTIC') {
            delete cleaned.swiftBic;
          }
          return (cleaned.accountHolderName || cleaned.accountHolderAddress || cleaned.iban || cleaned.swiftBic) ? cleaned : undefined;
        };

        const pln = cleanAccount(this.body.defaultBankDetails.pln);
        const eur = cleanAccount(this.body.defaultBankDetails.eur);
        if (pln || eur) {
          userRecord.defaultBankDetails = {
            ...(pln ? { pln } : {}),
            ...(eur ? { eur } : {})
          };
        } else {
          delete userRecord.defaultBankDetails;
        }
      }
    }

    if (isSelf) {
      userRecord.lastAccessedAt = new Date().toISOString();
    }

    const itemToSave = JSON.parse(JSON.stringify(userRecord));
    await ddb.put({
      TableName: DDB_TABLES.users,
      Item: itemToSave
    });

    this.targetUser = itemToSave;
    return itemToSave;
  }

  protected async getResources(): Promise<any[]> {
    if (!DDB_TABLES.users) return [];

    const search = this.queryParams?.search ? String(this.queryParams.search).toLowerCase() : '';
    const includeRoleAssignments = this.queryParams?.roleAssignments === 'true';
    const canViewRoleAssignments =
      this.callerUser?.isAdministrator ||
      this.callerUser?.isAuditor ||
      this.callerUser?.hasPermission(AppPermission.CONFIGURATIONS.USERS) ||
      this.callerUser?.hasPermission(AppPermission.CONFIGURATIONS.ROLES);

    const configurations = this.configurations || new Configurations({ PK: Configurations.PK });

    const canIncludeGuests = Boolean(
      this.callerUser?.isAdministrator ||
        this.callerUser?.isManager ||
        this.callerUser?.isAuditor ||
        this.callerUser?.hasPermission(AppPermission.CONFIGURATIONS.USERS) ||
        this.callerUser?.hasPermission(AppPermission.CONFIGURATIONS.GUESTS) ||
        this.callerUser?.hasPermission(AppPermission.HOME.STATISTICS)
    );
    const includeGuests = canIncludeGuests && this.queryParams?.includeGuests === 'true';
    let rawUsers: any[] = (await ddb.scan({ TableName: DDB_TABLES.users })) || [];

    // Skip guest users unless specifically requested with ?includeGuests=true
    if (!includeGuests) {
      rawUsers = rawUsers.filter(
        u => !u.isGuest && !String(u.userId || '').toLowerCase().startsWith('guest_') && !(u.roles || []).includes('GUEST')
      );
    }

    // Merge any known configured users who might not have logged in yet
    const existingIds = new Set(
      rawUsers.reduce((acc, u) => {
        if (u.userId) acc.push(String(u.userId).toLowerCase());
        if (u.nickname) acc.push(String(u.nickname).toLowerCase());
        if (u.preferredUsername) acc.push(String(u.preferredUsername).toLowerCase());
        return acc;
      }, [] as string[])
    );
    const knownConfigUserIds = Array.from(new Set([
      ...(configurations.administratorsIds || []),
      ...(configurations.managersIds || []),
      ...(configurations.auditorsIds || []),
      ...(configurations.blockedUserIds || []),
      ...(configurations.customRoles || []).reduce((acc, r) => [...acc, ...(r.userIds || [])], [] as string[])
    ].map(id => String(id || '').toLowerCase().trim()).filter(Boolean)));

    for (const configUserId of knownConfigUserIds) {
      if (!existingIds.has(configUserId) && !configUserId.startsWith('guest_')) {
        rawUsers.push({
          userId: configUserId,
          nickname: configUserId,
          preferredUsername: configUserId,
          firstName: '',
          lastName: '',
          name: '',
          email: '',
          section: '',
          sectionCode: '',
          country: '',
          roles: [],
          extendedRoles: [],
          lastLoginAt: '',
          lastAccessedAt: ''
        });
        existingIds.add(configUserId);
      }
    }

    if (search) {
      rawUsers = rawUsers.filter(
        u =>
          u.userId?.toLowerCase().includes(search) ||
          u.nickname?.toLowerCase().includes(search) ||
          u.preferredUsername?.toLowerCase().includes(search) ||
          u.name?.toLowerCase().includes(search) ||
          u.firstName?.toLowerCase().includes(search) ||
          u.lastName?.toLowerCase().includes(search) ||
          u.section?.toLowerCase().includes(search)
      );
    }
    rawUsers.sort((a, b): number => (a.name || a.nickname || a.preferredUsername || a.userId || '').localeCompare(b.name || b.nickname || b.preferredUsername || b.userId || ''));

    const isAccessStatistics = this.queryParams?.accessStatistics === 'true';
    const canViewAccessStatistics =
      this.callerUser?.isAdministrator ||
      this.callerUser?.isAuditor ||
      this.callerUser?.hasPermission(AppPermission.HOME.STATISTICS);

    if (isAccessStatistics && canViewAccessStatistics) {
      return rawUsers
        .filter(u => !!(u.lastAccessedAt || u.lastLoginAt))
        .sort((a, b) => {
          const aTime = new Date(a.lastAccessedAt || a.lastLoginAt).getTime() || 0;
          const bTime = new Date(b.lastAccessedAt || b.lastLoginAt).getTime() || 0;
          return bTime - aTime;
        })
        .map(u => this.sanitizeUserForOutput(u, false));
    }

    if (!canViewRoleAssignments || !includeRoleAssignments) {
      return rawUsers.slice(0, 50).map(u => this.sanitizeUserForOutput(u, false));
    }

    return rawUsers.map(rawUser => {
      const user = new User(rawUser);
      User.applyConfigurationPermissions(user, configurations);

      const matchesConfigList = (list?: string[]) => {
        if (!list || !Array.isArray(list)) return false;
        const targetUserId = String(user.userId || '').replace(/^@+/, '').toLowerCase().trim();
        const targetNickname = String(user.nickname || '').replace(/^@+/, '').toLowerCase().trim();
        const targetPref = String(user.preferredUsername || '').replace(/^@+/, '').toLowerCase().trim();
        return list.some(id => {
          const cleanId = String(id || '').replace(/^@+/, '').toLowerCase().trim();
          if (!cleanId) return false;
          return (
            (targetUserId && targetUserId === cleanId) ||
            (targetNickname && targetNickname === cleanId) ||
            (targetPref && targetPref === cleanId)
          );
        });
      };

      const manualSources = [
        ...(matchesConfigList(configurations.administratorsIds)
          ? [{ roleId: 'ADMINISTRATOR', roleName: 'ADMINISTRATOR', matchedExtendedRole: 'manual' }]
          : []),
        ...(matchesConfigList(configurations.managersIds)
          ? [{ roleId: 'MANAGER', roleName: 'MANAGER', matchedExtendedRole: 'manual' }]
          : []),
        ...(matchesConfigList(configurations.auditorsIds)
          ? [{ roleId: 'AUDITOR', roleName: 'AUDITOR', matchedExtendedRole: 'manual' }]
          : [])
      ];

      const customSources: Array<{ roleId: string; roleName: string; matchedExtendedRole: string }> = [];
      const seenCustomKeys = new Set<string>();

      for (const role of configurations.customRoles || []) {
        if (!user.customRoleIds.includes(role.id)) continue;

        if (matchesConfigList(role.userIds)) {
          customSources.push({ roleId: role.id, roleName: role.name, matchedExtendedRole: 'manual' });
        }

        for (const pattern of role.extendedRolePatterns || []) {
          if (User.matchesRolePattern(user, pattern)) {
            const key = `${role.id}:::${pattern}`;
            if (!seenCustomKeys.has(key)) {
              seenCustomKeys.add(key);
              customSources.push({ roleId: role.id, roleName: role.name, matchedExtendedRole: pattern });
            }
          }
        }
      }

      const builtInSources: Array<{ roleId: string; roleName: string; matchedExtendedRole: string }> = [];
      const seenBuiltInKeys = new Set<string>();
      const builtInOrder = ['ADMINISTRATOR', 'MANAGER', 'AUDITOR'];

      for (const targetRoleId of builtInOrder) {
        const matchingAssignments = (configurations.automaticRoleAssignments || []).filter(
          assignment => assignment.roleId === targetRoleId
        );

        for (const assignment of matchingAssignments) {
          for (const pattern of assignment.extendedRolePatterns || []) {
            if (User.matchesRolePattern(user, pattern)) {
              const key = `${assignment.roleId}:::${pattern}`;
              if (!seenBuiltInKeys.has(key)) {
                seenBuiltInKeys.add(key);
                builtInSources.push({
                  roleId: assignment.roleId,
                  roleName: assignment.roleId.replace(/_/g, ' '),
                  matchedExtendedRole: pattern
                });
              }
            }
          }
        }
      }

      return {
        ...this.sanitizeUserForOutput(rawUser, false),
        roleAssignmentSources: [...manualSources, ...builtInSources, ...customSources]
      };
    });
  }
}
