import { Component, OnInit } from '@angular/core';
import { ModalController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';

import { AppService } from '@app/app.service';
import { UsersService } from '@app/common/users.service';
import { ConfigurationsService } from './configurations.service';
import { Configurations } from '@models/configurations.model';
import { User } from '@models/user.model';

@Component({
  selector: 'app-user-role-mappings',
  template: `
    <ion-header>
      <ion-toolbar color="ideaToolbar">
        <ion-buttons slot="start">
          <ion-button [title]="'COMMON.CLOSE' | translate" (click)="close()">
            <ion-icon name="close-circle-outline" slot="icon-only"></ion-icon>
          </ion-button>
        </ion-buttons>
        <ion-title>{{ 'CONFIGURATIONS.OAUTH_MATCHED_USERS' | translate }}</ion-title>
        <ion-buttons slot="end">
          <ion-button
            [title]="'CONFIGURATIONS.REFRESH_ROLE_MAPPINGS' | translate"
            [disabled]="loading"
            (click)="refresh()"
          >
            <ion-icon name="refresh-outline" slot="icon-only"></ion-icon>
          </ion-button>
        </ion-buttons>
      </ion-toolbar>
      <ion-toolbar class="searchFilterToolbar">
        <div class="headerFilterContainer">
          <div class="searchWrapper">
            <ion-icon name="search-outline" class="searchIcon"></ion-icon>
            <input
              type="text"
              class="searchInput"
              [(ngModel)]="search"
              (input)="filterUsers()"
              [placeholder]="'CONFIGURATIONS.SEARCH_USERS' | translate"
            />
            <button *ngIf="search" class="clearSearchBtn" (click)="search = ''; filterUsers()">
              <ion-icon name="close-circle"></ion-icon>
            </button>
          </div>
          <div class="casFilterWrapper">
            <span class="filterLabel">{{ 'CONFIGURATIONS.FILTER_OAUTH_ROLE' | translate }}:</span>
            <ion-select
              interface="popover"
              class="filterSelect"
              [(ngModel)]="selectedCasPermission"
              (ionChange)="filterUsers()"
            >
              <ion-select-option value="">{{ 'COMMON.ALL' | translate }}</ion-select-option>
              <ion-select-option *ngFor="let permission of casPermissionOptions" [value]="permission">
                {{ permission }}
              </ion-select-option>
            </ion-select>
          </div>
        </div>
      </ion-toolbar>
    </ion-header>
    <ion-content class="mappingsContent">
      <div class="maxWidthContainer">
        <div class="tableResultsBar" *ngIf="users">
          <span class="resultsCountText">
            {{ 'COMMON.SHOWING_ITEMS_COUNT' | translate:{ current: filteredUsers.length, total: mappedUsersCount } }}
          </span>
          <button
            *ngIf="hasActiveFilters"
            type="button"
            class="resetFiltersInlineBtn"
            (click)="resetFilters()"
          >
            <ion-icon name="refresh-outline"></ion-icon>
            <span>{{ 'COMMON.RESET_FILTERS' | translate }}</span>
          </button>
        </div>

        <ion-list class="aList">
          <ion-item *ngIf="loading && !users">
            <ion-label><ion-skeleton-text animated></ion-skeleton-text></ion-label>
          </ion-item>
          <ion-item class="noElements" *ngIf="users && !filteredUsers.length">
            <ion-label>{{ 'CONFIGURATIONS.NO_OAUTH_MATCHED_USERS' | translate }}</ion-label>
          </ion-item>
          <ion-item *ngFor="let user of filteredUsers">
            <ion-label class="ion-text-wrap">
              <h2 class="userDisplayName">{{ getUserDisplayName(user) }}</h2>
              <p class="userMeta">
                <span class="userHandle" *ngIf="user.nickname">{{ user.nickname }}</span>
                <span *ngIf="user.country"> · {{ user.country }}</span>
                <span *ngIf="user.section"> · {{ user.section }}</span>
              </p>
              <p class="loginMeta">{{ 'COMMON.LAST_LOGIN' | translate }}: {{ getLastLoginLabel(user.lastLoginAt) }}</p>
              <div class="matchedRolesWrapper" *ngIf="getInheritedSources(user)?.length">
                <span class="matchedRolesLabel">{{ 'CONFIGURATIONS.MATCHED_ROLES' | translate }}:</span>
                <div class="tagsContainer">
                  <span *ngFor="let source of getInheritedSources(user)" class="sourceTag">
                    <span class="patternText">{{ source.matchedExtendedRole }}</span>
                    <span *ngIf="source.roleName" class="arrowSep"> → </span>
                    <span *ngIf="source.roleName" class="userRoleChip {{ getRoleClass(source.roleId) }}">{{ source.roleName }}</span>
                  </span>
                </div>
              </div>
            </ion-label>
            <ion-button fill="clear" color="medium" slot="end" *ngIf="user.preferredUsername || user.nickname" (click)="app.openAccountsProfile(user)">
              <ion-icon name="open-outline" slot="icon-only"></ion-icon>
            </ion-button>
          </ion-item>
        </ion-list>
      </div>
    </ion-content>
  `,
  styleUrls: ['./userRoleMappings.component.scss']
})
export class UserRoleMappingsComponent implements OnInit {
  users?: User[];
  configurations?: Configurations;
  filteredUsers: User[] = [];
  search = '';
  selectedCasPermission = '';
  casPermissionOptions: string[] = [];
  loading = false;

  constructor(
    private modalCtrl: ModalController,
    private usersService: UsersService,
    private configurationsService: ConfigurationsService,
    private translate: TranslateService,
    public app: AppService
  ) {}

  async ngOnInit(): Promise<void> {
    await this.refresh();
  }

  async refresh(): Promise<void> {
    this.loading = true;
    try {
      const [users, configurations] = await Promise.all([
        this.usersService.getAll({ roleAssignments: true }),
        this.configurationsService.get()
      ]);
      this.users = users;
      this.configurations = configurations;
      this.setCasPermissionOptions(configurations);
      this.filterUsers();
    } catch {
      this.users = [];
    } finally {
      this.loading = false;
    }
  }

  private setCasPermissionOptions(configurations: Configurations): void {
    const customPatterns = (configurations.customRoles || []).reduce(
      (acc, role) => [...acc, ...(role.extendedRolePatterns || [])],
      [] as string[]
    );
    const autoPatterns = (configurations.automaticRoleAssignments || []).reduce(
      (acc, assignment) => [...acc, ...(assignment.extendedRolePatterns || [])],
      [] as string[]
    );

    this.casPermissionOptions = Array.from(new Set([...customPatterns, ...autoPatterns])).sort();
    if (this.selectedCasPermission && !this.casPermissionOptions.includes(this.selectedCasPermission)) {
      this.selectedCasPermission = '';
    }
  }

  get mappedUsersCount(): number {
    return (this.users || []).filter((user) =>
      (user.roleAssignmentSources || []).some((source) => source.matchedExtendedRole !== 'manual')
    ).length;
  }

  get hasActiveFilters(): boolean {
    return !!this.search.trim() || !!this.selectedCasPermission;
  }

  resetFilters(): void {
    this.search = '';
    this.selectedCasPermission = '';
    this.filterUsers();
  }

  filterUsers(): void {
    const query = this.search.trim().toLowerCase();
    this.filteredUsers = (this.users || [])
      .filter(user => {
        const sources = user.roleAssignmentSources || [];
        const inheritedSources = sources.filter(source => source.matchedExtendedRole !== 'manual');
        if (!inheritedSources.length) return false;
        if (
          this.selectedCasPermission &&
          !inheritedSources.some(source => source.matchedExtendedRole === this.selectedCasPermission)
        ) {
          return false;
        }
        return true;
      })
      .filter(user => {
        if (!query) return true;
        return [
          user.userId,
          user.nickname,
          user.preferredUsername,
          user.firstName,
          user.lastName,
          user.section,
          user.country,
          user.email,
          user.notificationEmail
        ]
          .filter(Boolean)
          .some(val => val.toLowerCase().includes(query));
      });
  }

  getUserDisplayName(user: User): string {
    if (!user) return '';
    if (typeof user.getDisplayName === 'function') {
      const name = user.getDisplayName();
      if (name) return name;
    }
    const parts = [user.firstName, user.lastName].filter(Boolean);
    if (parts.length > 0) return parts.join(' ');
    if ((user as any).name) return (user as any).name;
    return user.nickname || user.preferredUsername || user.userId || '';
  }

  getRoleClass(roleId: string): string {
    const id = (roleId || '').toLowerCase();
    if (id.includes('admin')) return 'role-administrator';
    if (id.includes('manager')) return 'role-manager';
    if (id.includes('auditor')) return 'role-auditor';
    return 'role-custom';
  }

  getInheritedSources(user: User): User['roleAssignmentSources'] {
    const sources = (user.roleAssignmentSources || []).filter(source => source.matchedExtendedRole !== 'manual');
    if (!sources.length) return [];

    const getRolePriority = (roleId: string): number => {
      const id = (roleId || '').toUpperCase();
      if (id === 'ADMINISTRATOR' || id.includes('ADMIN')) return 1;
      if (id === 'MANAGER' || id.includes('MANAGER')) return 2;
      if (id === 'AUDITOR' || id.includes('AUDITOR')) return 3;
      return 4;
    };

    const getCustomRoleIndex = (roleId: string): number => {
      if (!this.configurations?.customRoles) return 0;
      const idx = this.configurations.customRoles.findIndex(r => r.id === roleId);
      return idx >= 0 ? idx : 999;
    };

    const getPatternDeclarationIndex = (roleId: string, pattern: string): number => {
      if (!this.configurations) return 0;
      const id = (roleId || '').toUpperCase();
      if (id.includes('ADMIN')) {
        const assignment = (this.configurations.automaticRoleAssignments || []).find(a => (a.roleId || '').toUpperCase().includes('ADMIN'));
        const idx = (assignment?.extendedRolePatterns || []).indexOf(pattern);
        return idx >= 0 ? idx : 999;
      }
      if (id.includes('MANAGER')) {
        const assignment = (this.configurations.automaticRoleAssignments || []).find(a => (a.roleId || '').toUpperCase().includes('MANAGER'));
        const idx = (assignment?.extendedRolePatterns || []).indexOf(pattern);
        return idx >= 0 ? idx : 999;
      }
      if (id.includes('AUDITOR')) {
        const assignment = (this.configurations.automaticRoleAssignments || []).find(a => (a.roleId || '').toUpperCase().includes('AUDITOR'));
        const idx = (assignment?.extendedRolePatterns || []).indexOf(pattern);
        return idx >= 0 ? idx : 999;
      }
      const customRole = (this.configurations.customRoles || []).find(r => r.id === roleId);
      const idx = (customRole?.extendedRolePatterns || []).indexOf(pattern);
      return idx >= 0 ? idx : 999;
    };

    return [...sources].sort((a, b) => {
      const prioA = getRolePriority(a.roleId);
      const prioB = getRolePriority(b.roleId);
      if (prioA !== prioB) return prioA - prioB;

      if (prioA === 4) {
        const roleOrderDiff = getCustomRoleIndex(a.roleId) - getCustomRoleIndex(b.roleId);
        if (roleOrderDiff !== 0) return roleOrderDiff;
      }

      return getPatternDeclarationIndex(a.roleId, a.matchedExtendedRole) -
             getPatternDeclarationIndex(b.roleId, b.matchedExtendedRole);
    });
  }

  getLastLoginLabel(lastLoginAt: string): string {
    if (!lastLoginAt) return this.translate.instant('CONFIGURATIONS.NEVER');
    const elapsed = Math.max(0, Date.now() - new Date(lastLoginAt).getTime());
    const minutes = Math.floor(elapsed / 60000);
    if (minutes < 1) return this.translate.instant('CONFIGURATIONS.JUST_NOW');
    if (minutes < 60) return this.translate.instant('CONFIGURATIONS.MINUTES_AGO', { count: minutes });
    const hours = Math.floor(minutes / 60);
    if (hours <= 24) return this.translate.instant('CONFIGURATIONS.HOURS_AGO', { count: hours });
    const d = new Date(lastLoginAt);
    return this.app.formatDate(d);
  }

  close(): void {
    this.modalCtrl.dismiss();
  }
}
