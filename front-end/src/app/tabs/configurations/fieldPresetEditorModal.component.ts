import { Component, Input, OnInit } from '@angular/core';
import { ModalController } from '@ionic/angular';
import { TranslateService } from '@ngx-translate/core';
import {
  DEFAULT_CONFIGURATIONS,
  FIELD_PRESET_LABEL_MAX_LENGTH,
  FieldPresetOption,
  FieldPresetVisibility,
  SECTION_OAUTH_ROLE_SUFFIXES,
  VALID_SECTION_ROLE_PATTERN,
  resolveFieldPresetLabel
} from '@models/configurations.model';
import { User } from '@models/user.model';
import { AppService } from '@app/app.service';

@Component({
  selector: 'app-field-preset-editor-modal',
  template: `
    <ion-header>
      <ion-toolbar color="ideaToolbar">
        <ion-buttons slot="start">
          <ion-button [title]="'COMMON.CLOSE' | translate" (click)="close()">
            <ion-icon name="close-circle-outline" slot="icon-only"></ion-icon>
          </ion-button>
        </ion-buttons>
        <ion-title>
          {{
            (preset
              ? kind === 'position'
                ? 'CONFIGURATIONS.EDIT_POSITION_PRESET'
                : 'CONFIGURATIONS.EDIT_FUNDING_PRESET'
              : kind === 'position'
                ? 'CONFIGURATIONS.ADD_POSITION_PRESET'
                : 'CONFIGURATIONS.ADD_FUNDING_PRESET'
            ) | translate
          }}
        </ion-title>
        <ion-buttons slot="end">
          <ion-button [title]="'COMMON.SAVE' | translate" (click)="save()">
            <ion-icon name="checkmark-circle-outline" slot="icon-only"></ion-icon>
          </ion-button>
        </ion-buttons>
      </ion-toolbar>
    </ion-header>

    <ion-content class="presetModalContent">
      <div class="maxWidthContainer">
        <ion-list class="aList">
          <!-- Localized Labels -->
          <ion-list-header>
            <ion-label>
              <h2>{{ 'CONFIGURATIONS.PRESET_LABEL_TITLE' | translate }}</h2>
              <p>{{ 'CONFIGURATIONS.PRESET_LABEL_I' | translate }}</p>
            </ion-label>
          </ion-list-header>

          <ion-item *ngIf="app.isLanguageAvailable('pl')">
            <ion-label position="stacked">{{ 'CONFIGURATIONS.PRESET_LABEL_PL' | translate }}</ion-label>
            <ion-input
              [(ngModel)]="labelPl"
              [maxlength]="maxLabelLength"
              [placeholder]="
                (kind === 'position'
                  ? 'CONFIGURATIONS.PRESET_POSITION_PL_PH'
                  : 'CONFIGURATIONS.PRESET_FUNDING_PL_PH'
                ) | translate
              "
            ></ion-input>
          </ion-item>

          <ion-item *ngIf="app.isLanguageAvailable('en')">
            <ion-label position="stacked">{{ 'CONFIGURATIONS.PRESET_LABEL_EN' | translate }}</ion-label>
            <ion-input
              [(ngModel)]="labelEn"
              [maxlength]="maxLabelLength"
              [placeholder]="
                (kind === 'position'
                  ? 'CONFIGURATIONS.PRESET_POSITION_EN_PH'
                  : 'CONFIGURATIONS.PRESET_FUNDING_EN_PH'
                ) | translate
              "
            ></ion-input>
          </ion-item>

          <div class="duplicateWarning" *ngIf="duplicateLabelWarning">
            <ion-icon name="warning-outline"></ion-icon>
            <span>{{ duplicateLabelWarning }}</span>
          </div>

          <!-- Enabled Toggle -->
          <ion-item class="ion-margin-top">
            <ion-label class="ion-text-wrap">
              {{ 'CONFIGURATIONS.PRESET_ENABLED' | translate }}
              <p>{{ 'CONFIGURATIONS.PRESET_ENABLED_I' | translate }}</p>
            </ion-label>
            <ion-toggle slot="end" [(ngModel)]="enabled"></ion-toggle>
          </ion-item>

          <!-- Visibility Mode -->
          <ion-list-header class="ion-padding-top">
            <ion-label>
              <h2>{{ 'CONFIGURATIONS.PRESET_VISIBILITY_TITLE' | translate }}</h2>
              <p>{{ 'CONFIGURATIONS.PRESET_VISIBILITY_I' | translate }}</p>
            </ion-label>
          </ion-list-header>

          <ion-segment [(ngModel)]="visibility" class="visibilitySegment">
            <ion-segment-button value="PUBLIC">
              <ion-label>{{ 'CONFIGURATIONS.PRESET_VISIBILITY_PUBLIC' | translate }}</ion-label>
            </ion-segment-button>
            <ion-segment-button value="RESTRICTED">
              <ion-label>{{ 'CONFIGURATIONS.PRESET_VISIBILITY_RESTRICTED' | translate }}</ion-label>
            </ion-segment-button>
          </ion-segment>

          <!-- Restricted Rules -->
          <ng-container *ngIf="visibility === 'RESTRICTED'">
            <div class="rulesHint">
              <ion-icon name="information-circle-outline"></ion-icon>
              <span>
                {{
                  (kind === 'sourceOfFunding'
                    ? 'CONFIGURATIONS.PRESET_RULES_OR_HINT_FUNDING'
                    : 'CONFIGURATIONS.PRESET_RULES_OR_HINT'
                  ) | translate
                }}
              </span>
            </div>

            <!-- Linked Positions (sourceOfFunding only) -->
            <ng-container *ngIf="kind === 'sourceOfFunding'">
              <ion-list-header class="ion-padding-top">
                <ion-label>
                  <h2>{{ 'CONFIGURATIONS.PRESET_LINKED_POSITIONS_TITLE' | translate }}</h2>
                  <p>{{ 'CONFIGURATIONS.PRESET_LINKED_POSITIONS_I' | translate }}</p>
                </ion-label>
              </ion-list-header>

              <ion-item class="noElements" *ngIf="!positionPresets?.length">
                <ion-label>{{ 'CONFIGURATIONS.PRESET_NO_POSITIONS_DEFINED' | translate }}</ion-label>
              </ion-item>

              <div class="quickRolesToggleRow" *ngIf="positionPresets?.length">
                <button
                  type="button"
                  class="quickRolesToggleBtn"
                  (click)="showLinkedPositions = !showLinkedPositions"
                >
                  <ion-icon [name]="showLinkedPositions ? 'chevron-up-outline' : 'chevron-down-outline'"></ion-icon>
                  <span>
                    {{
                      (showLinkedPositions
                        ? 'CONFIGURATIONS.PRESET_HIDE_LINKED_POSITIONS'
                        : 'CONFIGURATIONS.PRESET_SHOW_LINKED_POSITIONS'
                      ) | translate:{ count: positionPresets.length }
                    }}
                  </span>
                </button>
              </div>

              <div class="linkedPositionsList" *ngIf="showLinkedPositions && positionPresets?.length">
                <button
                  type="button"
                  class="linkedPositionRow"
                  *ngFor="let pos of positionPresets"
                  [class.selected]="hasPositionPreset(pos.id)"
                  (click)="togglePositionPreset(pos.id)"
                >
                  <ion-icon
                    [name]="hasPositionPreset(pos.id) ? 'checkbox' : 'square-outline'"
                    class="posCheckIcon"
                  ></ion-icon>
                  <span class="posLabel">{{ getPositionOptionLabel(pos) }}</span>
                  <span class="posBadges">
                    <ion-badge
                      mode="ios"
                      [color]="pos.visibility === 'PUBLIC' ? 'success' : 'warning'"
                      class="posBadge"
                    >
                      {{
                        (pos.visibility === 'PUBLIC'
                          ? 'CONFIGURATIONS.PRESET_VISIBILITY_PUBLIC'
                          : 'CONFIGURATIONS.PRESET_VISIBILITY_RESTRICTED'
                        ) | translate
                      }}
                    </ion-badge>
                    <ion-badge mode="ios" color="medium" class="posBadge" *ngIf="!pos.enabled">
                      {{ 'CONFIGURATIONS.PRESET_HIDDEN_BADGE' | translate }}
                    </ion-badge>
                  </span>
                </button>
              </div>

              <div class="selectedChipsBlock" *ngIf="selectedPositionPresets.length > 0 || missingPositionPresetIds.length > 0">
                <ion-chip *ngFor="let pos of selectedPositionPresets" color="primary" outline="true">
                  <ion-label>
                    {{ getPositionOptionLabel(pos) }}
                    <span *ngIf="pos.visibility === 'PUBLIC'"> ({{ 'CONFIGURATIONS.PRESET_VISIBILITY_PUBLIC' | translate }})</span>
                    <span *ngIf="!pos.enabled"> ({{ 'CONFIGURATIONS.PRESET_HIDDEN_BADGE' | translate }})</span>
                  </ion-label>
                  <ion-icon name="close-circle" (click)="removePositionPreset(pos.id)"></ion-icon>
                </ion-chip>
                <ion-chip *ngFor="let missingId of missingPositionPresetIds" color="danger" outline="true" class="missingPosChip">
                  <ion-label>{{ 'CONFIGURATIONS.PRESET_MISSING_POSITION_BADGE' | translate }}: {{ missingId }}</ion-label>
                  <ion-icon name="close-circle" (click)="removePositionPreset(missingId)"></ion-icon>
                </ion-chip>
              </div>

              <div class="duplicateWarning" *ngIf="hasSelectedPublicPosition">
                <ion-icon name="warning-outline"></ion-icon>
                <span>{{ 'CONFIGURATIONS.PRESET_LINKED_POSITION_PUBLIC_WARN' | translate }}</span>
              </div>

              <div class="duplicateWarning" *ngIf="hasSelectedHiddenPosition">
                <ion-icon name="warning-outline"></ion-icon>
                <span>{{ 'CONFIGURATIONS.PRESET_LINKED_POSITION_HIDDEN_WARN' | translate }}</span>
              </div>
            </ng-container>

            <!-- ESN Accounts Role Patterns -->
            <ion-list-header class="ion-padding-top">
              <ion-label>
                <h2>{{ 'CONFIGURATIONS.PRESET_ROLES_TITLE' | translate }}</h2>
                <p>{{ 'CONFIGURATIONS.PRESET_ROLES_I' | translate }}</p>
                <a
                  [href]="oauthRolesSpreadsheetUrl"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="spreadsheetLink"
                >
                  <ion-icon name="open-outline"></ion-icon>
                  <span>{{ 'CONFIGURATIONS.OAUTH_ROLES_SPREADSHEET_LINK' | translate }}</span>
                </a>
              </ion-label>
            </ion-list-header>

            <div class="quickRolesToggleRow" *ngIf="quickRolePatterns.length > 0">
              <button
                type="button"
                class="quickRolesToggleBtn"
                (click)="showQuickRoles = !showQuickRoles"
              >
                <ion-icon [name]="showQuickRoles ? 'chevron-up-outline' : 'chevron-down-outline'"></ion-icon>
                <span>
                  {{
                    (showQuickRoles
                      ? 'CONFIGURATIONS.PRESET_HIDE_QUICK_ROLES'
                      : 'CONFIGURATIONS.PRESET_SHOW_QUICK_ROLES'
                    ) | translate:{ count: quickRolePatterns.length }
                  }}
                </span>
              </button>
            </div>

            <div class="quickChipsBlock" *ngIf="showQuickRoles && quickRolePatterns.length > 0">
              <button
                type="button"
                class="quickChip"
                *ngFor="let role of quickRolePatterns"
                [class.selected]="hasRolePattern(role)"
                (click)="toggleRolePattern(role)"
              >
                {{ role }}
              </button>
            </div>

            <ion-item class="addRowItem">
              <ion-input
                [(ngModel)]="rolePatternInput"
                (keyup.enter)="addRolePattern()"
                [placeholder]="'PL:country-*, *:section-treasurer'"
              ></ion-input>
              <ion-button slot="end" fill="outline" size="small" (click)="addRolePattern()">
                {{ 'COMMON.ADD' | translate }}
              </ion-button>
            </ion-item>
            <div class="inlineError" *ngIf="rolePatternError">{{ rolePatternError }}</div>

            <div class="selectedChipsBlock" *ngIf="rolePatterns.length > 0">
              <ion-chip *ngFor="let role of rolePatterns" color="primary" outline="true">
                <ion-label class="font-mono">{{ role }}</ion-label>
                <ion-icon name="close-circle" (click)="removeRolePattern(role)"></ion-icon>
              </ion-chip>
            </div>

            <!-- ESN Accounts Usernames (matches Role Editor styling, no @ prefix) -->
            <ion-list-header class="ion-padding-top">
              <ion-label>
                <h2>{{ 'CONFIGURATIONS.PRESET_USERNAMES_TITLE' | translate }}</h2>
                <p>{{ 'CONFIGURATIONS.PRESET_USERNAMES_I' | translate }}</p>
              </ion-label>
            </ion-list-header>

            <ion-item class="noElements" *ngIf="!usernames.length">
              <ion-label>{{ 'CONFIGURATIONS.NO_USERS_ADDED' | translate }}</ion-label>
            </ion-item>

            <ion-item *ngFor="let handle of usernames" class="assignedUserItem">
              <ion-label class="ion-text-wrap">
                <span class="assignedUserName">{{ getUserIdentifier(handle) }}</span>
                <span class="unregisteredBadge" *ngIf="isUnregisteredHandle(handle)">
                  {{ 'CONFIGURATIONS.USER_NOT_REGISTERED' | translate }}
                </span>
              </ion-label>
              <ion-button
                fill="clear"
                color="medium"
                slot="end"
                (click)="openAccountsProfile(handle)"
                [title]="'COMMON.OPEN' | translate"
              >
                <ion-icon name="open-outline" slot="icon-only"></ion-icon>
              </ion-button>
              <ion-button
                fill="clear"
                color="danger"
                slot="end"
                (click)="removeUsername(handle)"
                [title]="'COMMON.DELETE' | translate"
              >
                <ion-icon name="trash-outline" slot="icon-only"></ion-icon>
              </ion-button>
            </ion-item>

            <div class="addUserWrapper">
              <div class="addUserInputRow">
                <ion-input
                  [(ngModel)]="usernameInput"
                  (ionFocus)="showUserSuggestions = true"
                  (ionBlur)="hideUserSuggestionsDelayed()"
                  (keyup.enter)="addUsernameFromInput()"
                  [placeholder]="'CONFIGURATIONS.USERNAME_PLACEHOLDER' | translate"
                ></ion-input>
                <ion-button
                  size="small"
                  [disabled]="!usernameInput?.trim()"
                  (click)="addUsernameFromInput()"
                >
                  {{ 'COMMON.ADD' | translate }}
                </ion-button>
              </div>

              <div class="suggestionsList" *ngIf="showUserSuggestions && filteredUserSuggestions.length > 0">
                <div
                  class="suggestionItem"
                  *ngFor="let item of filteredUserSuggestions"
                  (mousedown)="selectSuggestedUser(item.handle)"
                >
                  <span class="suggestionName">{{ item.displayName }}</span>
                  <span class="suggestionSection" *ngIf="item.section">{{ item.section }}</span>
                </div>
              </div>
            </div>
          </ng-container>

          <div class="inlineError validationError" *ngIf="validationError">{{ validationError }}</div>

          <div class="submitWrapper">
            <ion-button expand="block" (click)="save()" class="saveBtn">
              <ion-icon slot="start" name="save-outline"></ion-icon>
              {{ 'COMMON.SAVE' | translate }}
            </ion-button>
          </div>
        </ion-list>
      </div>
    </ion-content>
  `,
  styles: [
    `
      .presetModalContent {
        --background: var(--bg-body);
      }
      .maxWidthContainer {
        max-width: 760px;
        margin: 0 auto;
        padding: 16px 16px calc(40px + env(safe-area-inset-bottom, 0px));
      }
      @media (max-width: 640px) {
        .maxWidthContainer {
          padding: 12px 12px calc(32px + env(safe-area-inset-bottom, 0px));
        }
      }
      ion-label[position='stacked'] {
        color: var(--text-medium);
        font-size: 0.72rem;
        font-weight: 600;
        line-height: 1.35;
        margin: 10px 0 2px 0;
        text-transform: uppercase;
        letter-spacing: 0.04em;
        transform: none;
        -webkit-transform: none;
        width: 100%;
        max-width: 100%;
        white-space: normal;
        overflow: visible;
      }
      .visibilitySegment {
        margin-bottom: 12px;
        --background: var(--bg-card);
        border-radius: 8px;
        border: 1px solid var(--border-color);
      }
      .rulesHint {
        display: flex;
        align-items: flex-start;
        gap: 8px;
        padding: 10px 12px;
        border-radius: 8px;
        background: rgba(var(--ion-color-primary-rgb, 0, 174, 239), 0.08);
        color: var(--text-dark);
        font-size: 0.85rem;
        line-height: 1.4;
        margin: 4px 0 8px;
      }
      .rulesHint ion-icon {
        font-size: 1.15rem;
        color: var(--ion-color-primary, #00aeef);
        flex-shrink: 0;
        margin-top: 2px;
      }
      .spreadsheetLink {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        margin-top: 6px;
        color: var(--ion-color-primary, #0055b8);
        font-size: 0.82rem;
        font-weight: 600;
        text-decoration: none;
      }
      .spreadsheetLink:hover {
        text-decoration: underline;
      }
      .spreadsheetLink ion-icon {
        font-size: 0.95rem;
      }
      :host-context(body.dark) .spreadsheetLink {
        color: #38bdf8;
      }
      .duplicateWarning {
        display: flex;
        align-items: flex-start;
        gap: 8px;
        padding: 10px 12px;
        border-radius: 8px;
        background: rgba(var(--ion-color-warning-rgb, 255, 196, 9), 0.14);
        border: 1px solid rgba(var(--ion-color-warning-rgb, 255, 196, 9), 0.4);
        color: var(--text-dark);
        font-size: 0.84rem;
        line-height: 1.4;
        margin: 8px 0 4px;
      }
      .duplicateWarning ion-icon {
        font-size: 1.15rem;
        color: var(--ion-color-warning-shade, #e0a800);
        flex-shrink: 0;
        margin-top: 2px;
      }
      .quickRolesToggleRow {
        margin: 4px 0 8px;
      }
      .quickRolesToggleBtn {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 6px 10px;
        border-radius: 8px;
        border: 1px solid var(--ion-color-step-200, #cbd5e1);
        background: var(--ion-card-background, #ffffff);
        color: var(--text-dark);
        font-size: 0.8rem;
        font-weight: 600;
        cursor: pointer;
        transition: border-color 0.15s ease, color 0.15s ease;
      }
      .quickRolesToggleBtn:hover {
        border-color: var(--ion-color-primary, #00aeef);
        color: var(--ion-color-primary, #00aeef);
      }
      .quickRolesToggleBtn ion-icon {
        font-size: 0.95rem;
      }
      .quickChipsBlock {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
        margin-bottom: 10px;
      }
      .quickChip {
        border: 1px solid var(--ion-color-step-250, #cbd5e1);
        background: var(--ion-card-background, #ffffff);
        color: var(--text-dark);
        border-radius: 999px;
        padding: 5px 10px;
        font-size: 0.76rem;
        font-family: monospace;
        cursor: pointer;
        transition: all 0.15s ease;
      }
      .quickChip:hover:not(.selected) {
        border-color: var(--ion-color-primary, #00aeef);
        color: var(--ion-color-primary, #00aeef);
      }
      .quickChip.selected {
        background: var(--ion-color-primary, #00aeef);
        color: #fff;
        border-color: var(--ion-color-primary, #00aeef);
      }
      .linkedPositionsList {
        display: flex;
        flex-direction: column;
        gap: 6px;
        margin: 4px 0 10px;
      }
      .linkedPositionRow {
        width: 100%;
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 9px 12px;
        border-radius: 8px;
        border: 1px solid var(--border-color);
        background: var(--bg-card);
        color: var(--text-dark);
        text-align: left;
        cursor: pointer;
        transition: border-color 0.15s ease, background-color 0.15s ease;
      }
      .linkedPositionRow:hover {
        border-color: rgba(var(--ion-color-primary-rgb, 0, 174, 239), 0.5);
      }
      .linkedPositionRow.selected {
        border-color: var(--ion-color-primary, #00aeef);
        background: rgba(var(--ion-color-primary-rgb, 0, 174, 239), 0.08);
      }
      .linkedPositionRow .posCheckIcon {
        font-size: 1.2rem;
        flex-shrink: 0;
        color: var(--text-medium);
      }
      .linkedPositionRow.selected .posCheckIcon {
        color: var(--ion-color-primary, #00aeef);
      }
      .linkedPositionRow .posLabel {
        flex: 1 1 auto;
        min-width: 0;
        font-size: 0.9rem;
        font-weight: 500;
        overflow-wrap: anywhere;
      }
      .linkedPositionRow .posBadges {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        flex-shrink: 0;
      }
      .posBadge {
        font-size: 0.68rem;
        font-weight: 600;
        padding: 2px 6px;
      }
      .selectedChipsBlock ion-chip.missingPosChip {
        --color: var(--ion-color-danger, #eb445a);
        color: var(--ion-color-danger, #eb445a);
        border-color: rgba(var(--ion-color-danger-rgb, 235, 68, 90), 0.45);
        background: rgba(var(--ion-color-danger-rgb, 235, 68, 90), 0.1);
      }
      .selectedChipsBlock ion-chip.missingPosChip ion-label,
      .selectedChipsBlock ion-chip.missingPosChip ion-icon {
        color: var(--ion-color-danger, #eb445a);
      }
      .addRowItem {
        margin-bottom: 6px;
      }
      .selectedChipsBlock {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
        margin: 6px 0 10px;
      }
      .selectedChipsBlock ion-chip {
        margin: 0;
        --color: var(--ion-color-primary, #00aeef);
        color: var(--ion-color-primary, #00aeef);
        border-color: rgba(var(--ion-color-primary-rgb, 0, 174, 239), 0.45);
        background: rgba(var(--ion-color-primary-rgb, 0, 174, 239), 0.1);
      }
      .selectedChipsBlock ion-chip ion-label,
      .selectedChipsBlock ion-chip ion-icon {
        color: var(--ion-color-primary, #00aeef);
      }
      .assignedUserItem .assignedUserName {
        font-weight: 600;
        color: var(--text-dark);
      }
      .assignedUserItem .unregisteredBadge {
        display: inline-block;
        margin-left: 8px;
        font-size: 0.72rem;
        font-weight: 600;
        padding: 2px 8px;
        border-radius: 6px;
        background: rgba(var(--ion-color-warning-rgb, 255, 196, 9), 0.15);
        color: var(--ion-color-warning-shade, #b38600);
      }
      .addUserWrapper {
        position: relative;
        margin-top: 8px;
        margin-bottom: 16px;
      }
      .addUserInputRow {
        display: flex;
        align-items: center;
        gap: 8px;
        background: var(--bg-card);
        border: 1px solid var(--border-color);
        border-radius: 10px;
        padding: 4px 8px 4px 14px;
        box-shadow: 0 1px 4px rgba(0, 0, 0, 0.04);
      }
      .addUserInputRow ion-input {
        --color: var(--text-dark);
        font-weight: 500;
        flex: 1 1 auto;
        min-width: 0;
      }
      .addUserInputRow ion-button {
        flex-shrink: 0;
        font-weight: 600;
      }
      .suggestionsList {
        position: absolute;
        top: calc(100% + 4px);
        left: 0;
        right: 0;
        z-index: 1000;
        background: var(--bg-card);
        border: 1px solid var(--border-color);
        border-radius: 10px;
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.15);
        max-height: 220px;
        overflow-y: auto;
      }
      .suggestionItem {
        display: flex;
        justify-content: space-between;
        align-items: center;
        flex-wrap: wrap;
        gap: 4px 8px;
        padding: 10px 14px;
        cursor: pointer;
        transition: background 0.15s ease;
        border-bottom: 1px solid var(--border-color);
      }
      .suggestionItem:last-child {
        border-bottom: none;
      }
      .suggestionItem:hover {
        background: rgba(var(--ion-color-primary-rgb, 0, 174, 239), 0.08);
      }
      .suggestionName {
        font-weight: 600;
        color: var(--text-dark);
        font-size: 0.9rem;
        overflow-wrap: anywhere;
      }
      .suggestionSection {
        font-size: 0.78rem;
        color: var(--text-medium);
      }
      .inlineError {
        color: var(--ion-color-danger, #eb445a);
        font-size: 0.82rem;
        margin: 4px 2px 8px;
      }
      .validationError {
        padding: 8px 12px;
        border-radius: 8px;
        background: rgba(var(--ion-color-danger-rgb, 235, 68, 90), 0.08);
        margin-top: 12px;
      }
      .submitWrapper {
        margin-top: 20px;
      }
      .saveBtn {
        --border-radius: 8px;
        font-weight: 600;
      }
      :host-context(body.dark) .quickRolesToggleBtn {
        background: rgba(255, 255, 255, 0.05);
        border-color: rgba(255, 255, 255, 0.16);
        color: #f8fafc;
      }
      :host-context(body.dark) .quickRolesToggleBtn:hover {
        border-color: #38bdf8;
        color: #38bdf8;
      }
      :host-context(body.dark) .quickChip:not(.selected) {
        background: rgba(255, 255, 255, 0.05);
        border-color: rgba(255, 255, 255, 0.16);
      }
      :host-context(body.dark) .linkedPositionRow {
        background: rgba(255, 255, 255, 0.04);
        border-color: rgba(255, 255, 255, 0.14);
        color: #f8fafc;
      }
      :host-context(body.dark) .linkedPositionRow.selected {
        border-color: #38bdf8;
        background: rgba(56, 189, 248, 0.14);
      }
      :host-context(body.dark) .linkedPositionRow .posCheckIcon {
        color: #94a3b8;
      }
      :host-context(body.dark) .linkedPositionRow.selected .posCheckIcon {
        color: #38bdf8;
      }
      :host-context(body.dark) .suggestionsList {
        border: 1px solid rgba(255, 255, 255, 0.08);
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.4);
      }
      :host-context(body.dark) .addUserInputRow {
        border-color: rgba(255, 255, 255, 0.08);
        box-shadow: 0 4px 14px rgba(0, 0, 0, 0.25);
      }
    `
  ]
})
export class FieldPresetEditorModalComponent implements OnInit {
  @Input() kind: 'position' | 'sourceOfFunding' = 'position';
  @Input() preset?: FieldPresetOption;
  @Input() existingPresets: FieldPresetOption[] = [];
  @Input() positionPresets: FieldPresetOption[] = [];
  @Input() roleOptions: string[] = [];
  @Input() allUsers: User[] = [];

  public readonly maxLabelLength = FIELD_PRESET_LABEL_MAX_LENGTH;

  public labelPl = '';
  public labelEn = '';
  public enabled = true;
  public visibility: FieldPresetVisibility = 'PUBLIC';
  public rolePatterns: string[] = [];
  public usernames: string[] = [];
  public positionPresetIds: string[] = [];

  public rolePatternInput = '';
  public rolePatternError = '';
  public usernameInput = '';
  public showUserSuggestions = false;
  public validationError = '';

  public quickRolePatterns: string[] = [];
  public showQuickRoles = false;
  public showLinkedPositions = false;

  constructor(
    private modalCtrl: ModalController,
    private translate: TranslateService,
    public app: AppService
  ) {}

  ngOnInit(): void {
    const countryRoles = Array.isArray(this.roleOptions) ? this.roleOptions : [];
    const sectionWildcards = SECTION_OAUTH_ROLE_SUFFIXES.map(suffix => `*:${suffix}`);
    this.quickRolePatterns = Array.from(new Set([...countryRoles, ...sectionWildcards]));

    if (this.preset) {
      this.labelPl = this.preset.label?.pl || '';
      this.labelEn = this.preset.label?.en || '';
      this.enabled = this.preset.enabled !== false;
      this.visibility = this.preset.visibility === 'RESTRICTED' ? 'RESTRICTED' : 'PUBLIC';
      this.rolePatterns = [...(this.preset.rolePatterns || [])];
      this.usernames = [...(this.preset.usernames || [])];
      this.positionPresetIds = this.kind === 'sourceOfFunding' ? [...(this.preset.positionPresetIds || [])] : [];
    }
  }

  public getPositionOptionLabel(pos: FieldPresetOption): string {
    return resolveFieldPresetLabel(pos?.label, this.translate.currentLang || 'pl');
  }

  public get oauthRolesSpreadsheetUrl(): string {
    return (
      (this.app.configurations?.oauthRolesSpreadsheetURL || '').trim() ||
      DEFAULT_CONFIGURATIONS.oauthRolesSpreadsheetURL
    );
  }

  public hasPositionPreset(posId: string): boolean {
    return this.positionPresetIds.includes(posId);
  }

  public togglePositionPreset(posId: string): void {
    if (!posId) return;
    const idx = this.positionPresetIds.indexOf(posId);
    if (idx >= 0) {
      this.positionPresetIds.splice(idx, 1);
    } else {
      this.positionPresetIds.push(posId);
    }
    this.validationError = '';
  }

  public removePositionPreset(posId: string): void {
    this.positionPresetIds = this.positionPresetIds.filter(id => id !== posId);
  }

  public get selectedPositionPresets(): FieldPresetOption[] {
    if (this.kind !== 'sourceOfFunding') return [];
    return (this.positionPresets || []).filter(p => this.positionPresetIds.includes(p.id));
  }

  public get missingPositionPresetIds(): string[] {
    if (this.kind !== 'sourceOfFunding') return [];
    const existingIds = new Set((this.positionPresets || []).map(p => p.id));
    return this.positionPresetIds.filter(id => !existingIds.has(id));
  }

  public get hasSelectedPublicPosition(): boolean {
    if (this.kind !== 'sourceOfFunding') return false;
    return this.positionPresetIds.some(id => {
      const pos = (this.positionPresets || []).find(p => p.id === id);
      return Boolean(pos && pos.visibility === 'PUBLIC');
    });
  }

  public get hasSelectedHiddenPosition(): boolean {
    if (this.kind !== 'sourceOfFunding') return false;
    return this.positionPresetIds.some(id => {
      const pos = (this.positionPresets || []).find(p => p.id === id);
      return Boolean(pos && !pos.enabled);
    });
  }

  public get duplicateLabelWarning(): string {
    const pl = (this.labelPl || '').trim().toLowerCase();
    const en = (this.labelEn || '').trim().toLowerCase();
    if (!pl && !en) return '';
    const currentId = this.preset?.id;
    const duplicates: string[] = [];
    for (const other of this.existingPresets || []) {
      if (!other || (currentId && other.id === currentId)) continue;
      const otherPl = (other.label?.pl || '').trim().toLowerCase();
      const otherEn = (other.label?.en || '').trim().toLowerCase();
      if (pl && (pl === otherPl || pl === otherEn) && !duplicates.includes('PL')) {
        duplicates.push('PL');
      }
      if (en && (en === otherPl || en === otherEn) && !duplicates.includes('EN')) {
        duplicates.push('EN');
      }
    }
    if (duplicates.length === 0) return '';
    return this.translate.instant('CONFIGURATIONS.PRESET_DUPLICATE_WARNING', {
      langs: duplicates.join(' / ')
    });
  }

  public hasRolePattern(role: string): boolean {
    const key = role.trim().toLowerCase();
    return this.rolePatterns.some(r => r.trim().toLowerCase() === key);
  }

  public toggleRolePattern(role: string): void {
    const key = role.trim().toLowerCase();
    const idx = this.rolePatterns.findIndex(r => r.trim().toLowerCase() === key);
    if (idx >= 0) {
      this.rolePatterns.splice(idx, 1);
    } else {
      this.rolePatterns.push(role.trim());
    }
    this.validationError = '';
  }

  public addRolePattern(): void {
    const val = (this.rolePatternInput || '').trim();
    this.rolePatternError = '';
    if (!val) return;
    if (!VALID_SECTION_ROLE_PATTERN.test(val)) {
      this.rolePatternError = this.translate.instant('CONFIGURATIONS.PRESET_INVALID_ROLE_PATTERN');
      return;
    }
    if (!this.hasRolePattern(val)) {
      this.rolePatterns.push(val);
    }
    this.rolePatternInput = '';
    this.validationError = '';
  }

  public removeRolePattern(role: string): void {
    this.rolePatterns = this.rolePatterns.filter(r => r !== role);
  }

  private findUserByHandle(handle: string): User | undefined {
    const clean = String(handle || '').replace(/^@+/, '').trim().toLowerCase();
    if (!clean) return undefined;
    return (this.allUsers || []).find(
      u =>
        (u?.preferredUsername || '').trim().toLowerCase() === clean ||
        (u?.nickname || '').trim().toLowerCase() === clean
    );
  }

  public getUserIdentifier(handle: string): string {
    const user = this.findUserByHandle(handle);
    if (user) {
      const parts = [user.firstName, user.lastName].filter(Boolean);
      const nick = (user.preferredUsername || user.nickname || '').trim();
      if (parts.length > 0) {
        return nick ? `${parts.join(' ')} (${nick})` : parts.join(' ');
      }
      if (typeof user.getDisplayName === 'function') {
        const name = user.getDisplayName();
        if (name && name !== user.userId) {
          return nick && !name.includes(nick) ? `${name} (${nick})` : name;
        }
      }
      return nick || handle;
    }
    return String(handle || '').replace(/^@+/, '').trim();
  }

  public isUnregisteredHandle(handle: string): boolean {
    return !this.findUserByHandle(handle);
  }

  public openAccountsProfile(handle: string): void {
    const user = this.findUserByHandle(handle);
    this.app.openAccountsProfile(user || String(handle || '').replace(/^@+/, '').trim());
  }

  public get filteredUserSuggestions(): Array<{ displayName: string; handle: string; section?: string }> {
    const q = (this.usernameInput || '').trim().toLowerCase().replace(/^@+/, '');
    if (!q || !Array.isArray(this.allUsers) || this.allUsers.length === 0) return [];
    const results: Array<{ displayName: string; handle: string; section?: string }> = [];
    const seen = new Set<string>();
    for (const u of this.allUsers) {
      const handle = String(u?.preferredUsername || u?.nickname || '').trim().toLowerCase();
      if (!handle || seen.has(handle) || this.usernames.includes(handle)) continue;
      const fullName = `${u?.firstName || ''} ${u?.lastName || ''}`.trim();
      const haystack = `${fullName} ${handle} ${u?.nickname || ''} ${u?.email || ''}`.toLowerCase();
      if (haystack.includes(q)) {
        seen.add(handle);
        results.push({
          displayName: fullName ? `${fullName} (${handle})` : handle,
          handle,
          section: u?.section || u?.sectionCode || undefined
        });
        if (results.length >= 8) break;
      }
    }
    return results;
  }

  public selectSuggestedUser(handle: string): void {
    const normalized = String(handle || '').trim().toLowerCase().replace(/^@+/, '');
    if (normalized && !this.usernames.includes(normalized)) {
      this.usernames.push(normalized);
    }
    this.usernameInput = '';
    this.showUserSuggestions = false;
    this.validationError = '';
  }

  public addUsernameFromInput(): void {
    const val = String(this.usernameInput || '').trim().toLowerCase().replace(/^@+/, '');
    if (!val) return;
    if (!this.usernames.includes(val)) {
      this.usernames.push(val);
    }
    this.usernameInput = '';
    this.showUserSuggestions = false;
    this.validationError = '';
  }

  public removeUsername(handle: string): void {
    this.usernames = this.usernames.filter(u => u !== handle);
  }

  public hideUserSuggestionsDelayed(): void {
    setTimeout(() => {
      this.showUserSuggestions = false;
    }, 150);
  }

  private generateId(): string {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    return `preset_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  }

  public save(): void {
    this.validationError = '';
    this.rolePatternError = '';

    // Flush pending inputs if user forgot to press Add
    if ((this.rolePatternInput || '').trim()) {
      this.addRolePattern();
      if (this.rolePatternError) return;
    }
    if ((this.usernameInput || '').trim()) {
      this.addUsernameFromInput();
    }

    const pl = (this.labelPl || '').trim().slice(0, this.maxLabelLength);
    const en = (this.labelEn || '').trim().slice(0, this.maxLabelLength);

    if (!pl && !en) {
      this.validationError = this.translate.instant('CONFIGURATIONS.PRESET_LABEL_REQUIRED');
      return;
    }

    const hasLinkedPositions = this.kind === 'sourceOfFunding' && this.positionPresetIds.length > 0;
    if (
      this.visibility === 'RESTRICTED' &&
      this.enabled &&
      this.rolePatterns.length === 0 &&
      this.usernames.length === 0 &&
      !hasLinkedPositions
    ) {
      this.validationError = this.translate.instant(
        this.kind === 'sourceOfFunding'
          ? 'CONFIGURATIONS.PRESET_RULES_REQUIRED_FUNDING'
          : 'CONFIGURATIONS.PRESET_RULES_REQUIRED'
      );
      return;
    }

    const result: FieldPresetOption = {
      id: this.preset?.id || this.generateId(),
      label: { pl, en },
      enabled: this.enabled,
      visibility: this.visibility,
      ...(this.visibility === 'RESTRICTED'
        ? {
            rolePatterns: [...this.rolePatterns],
            usernames: [...this.usernames],
            ...(this.kind === 'sourceOfFunding' ? { positionPresetIds: [...this.positionPresetIds] } : {})
          }
        : {})
    };

    this.modalCtrl.dismiss({ preset: result });
  }

  public close(): void {
    this.modalCtrl.dismiss();
  }
}
