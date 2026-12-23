import { NgModule } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { IonicModule } from '@ionic/angular';
import { TranslateModule } from '@ngx-translate/core';

import { ConfigurationsPage } from './configurations.page';
import { ConfigurationsPageRoutingModule } from './configurations.routing.module';
import { RoleEditorComponent } from './roleEditor.component';
import { UserRoleMappingsComponent } from './userRoleMappings.component';
import { GuestInviteModalComponent } from './guestInviteModal.component';
import { GuestInstructionsModalComponent } from './guestInstructionsModal.component';
import { AppLockMessageModalComponent } from './appLockMessageModal.component';
import { EmailTemplateComponent } from './emailTemplate/emailTemplate.component';
import { OAuthRolesModalComponent } from './oauthRolesModal.component';
import { ThreadSubjectModalComponent } from './threadSubjectModal.component';
import { UserDetailsModalComponent } from './userDetailsModal.component';
import { FieldPresetEditorModalComponent } from './fieldPresetEditorModal.component';
import { LogsPanelComponent } from './logs/logsPanel.component';
import { LogDetailsModalComponent } from './logs/logDetailsModal.component';
import { AppDatePipe } from '../../pipes/app-date.pipe';
import { ProtectedAttachmentDirective } from '../../common/protected-attachment.directive';

@NgModule({
  imports: [
    CommonModule,
    FormsModule,
    IonicModule,
    TranslateModule,
    ConfigurationsPageRoutingModule,
    AppDatePipe,
    UserDetailsModalComponent,
    ProtectedAttachmentDirective
  ],
  declarations: [
    ConfigurationsPage,
    RoleEditorComponent,
    UserRoleMappingsComponent,
    GuestInviteModalComponent,
    GuestInstructionsModalComponent,
    AppLockMessageModalComponent,
    EmailTemplateComponent,
    OAuthRolesModalComponent,
    ThreadSubjectModalComponent,
    LogsPanelComponent,
    LogDetailsModalComponent,
    FieldPresetEditorModalComponent
  ]
})
export class ConfigurationsModule {}
