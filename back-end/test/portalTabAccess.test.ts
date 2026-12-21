import test from 'node:test';
import * as assert from 'node:assert/strict';

import { Configurations } from '../src/models/configurations.model';
import { MeetingRecord, SectionSubAccount } from '../src/models/subledgers.model';
import { User } from '../src/models/user.model';
import {
  buildPortalTabAccessSummary,
  filterAccessiblePortalMeetings
} from '../src/services/assignedBudgetsAccess';

test('buildPortalTabAccessSummary grants section access for matching local section role and respects disabled portal', () => {
  const user = new User({
    userId: 'treasurer.wroc',
    extendedRoles: ['PL-WROC-PWR:treasurer']
  });

  const sections = [
    new SectionSubAccount({
      id: 'sec-1',
      year: 2026,
      sectionCode: 'WROC',
      sectionName: 'ESN PWr',
      esnAccountsSectionCode: 'PL-WROC-PWR'
    })
  ];

  const enabledCfg = new Configurations({
    sectionPortalConfig: {
      enabled: true,
      allowedSectionRoles: ['treasurer', 'president'],
      customSectionRolePatterns: []
    },
    budgetPortalConfig: {
      enabled: true,
      showInactiveSubBudgets: true,
      globalViewerRolePatterns: []
    }
  });

  const enabledSummary = buildPortalTabAccessSummary({
    user,
    allSections: sections,
    allMeetings: [],
    configurations: enabledCfg
  });

  assert.deepStrictEqual(enabledSummary, {
    canPreviewAll: false,
    hasAnySections: true,
    hasAnySubBudgets: false,
    hasSectionAccess: true,
    hasBudgetAccess: false
  });

  const disabledCfg = new Configurations({
    ...enabledCfg,
    sectionPortalConfig: {
      enabled: false,
      allowedSectionRoles: ['treasurer'],
      customSectionRolePatterns: []
    }
  });

  const disabledSummary = buildPortalTabAccessSummary({
    user,
    allSections: sections,
    allMeetings: [],
    configurations: disabledCfg
  });

  assert.strictEqual(disabledSummary.hasSectionAccess, false);
  assert.strictEqual(disabledSummary.hasAnySections, true);
});

test('buildPortalTabAccessSummary & filterAccessiblePortalMeetings respect showInactiveSubBudgets and admin preview', () => {
  const viewer = new User({
    userId: 'oc.member',
    nickname: 'oc.member',
    preferredUsername: 'oc.member'
  });

  const settledMeeting = new MeetingRecord({
    id: 'm-settled',
    year: 2025,
    name: 'NP 2025',
    subBudgetKind: 'EVENT',
    status: 'SETTLED',
    isActive: true,
    viewerUsernames: ['oc.member']
  });

  const activeMeeting = new MeetingRecord({
    id: 'm-active',
    year: 2026,
    name: 'NP 2026',
    subBudgetKind: 'EVENT',
    status: 'ACTIVE',
    isActive: true,
    viewerUsernames: ['oc.member']
  });

  const hideInactiveCfg = new Configurations({
    budgetPortalConfig: {
      enabled: true,
      showInactiveSubBudgets: false,
      globalViewerRolePatterns: []
    }
  });

  const settledOnlySummary = buildPortalTabAccessSummary({
    user: viewer,
    allSections: [],
    allMeetings: [settledMeeting],
    configurations: hideInactiveCfg
  });
  assert.strictEqual(settledOnlySummary.hasBudgetAccess, false);
  assert.strictEqual(settledOnlySummary.hasAnySubBudgets, true);

  const withActiveSummary = buildPortalTabAccessSummary({
    user: viewer,
    allSections: [],
    allMeetings: [settledMeeting, activeMeeting],
    configurations: hideInactiveCfg
  });
  assert.strictEqual(withActiveSummary.hasBudgetAccess, true);

  const filtered = filterAccessiblePortalMeetings({
    user: viewer,
    allMeetings: [settledMeeting, activeMeeting],
    configurations: hideInactiveCfg,
    previewAll: false
  });
  assert.deepStrictEqual(
    filtered.map((m) => m.id),
    ['m-active']
  );

  const admin = new User({
    userId: 'admin.user',
    isAdministrator: true
  });
  const adminSummary = buildPortalTabAccessSummary({
    user: admin,
    allSections: [],
    allMeetings: [settledMeeting],
    configurations: hideInactiveCfg
  });
  assert.strictEqual(adminSummary.canPreviewAll, true);
  assert.strictEqual(adminSummary.hasAnySubBudgets, true);
  assert.strictEqual(adminSummary.hasBudgetAccess, false);

  const adminPreviewAll = filterAccessiblePortalMeetings({
    user: admin,
    allMeetings: [settledMeeting, activeMeeting],
    configurations: hideInactiveCfg,
    previewAll: true
  });
  assert.strictEqual(adminPreviewAll.length, 2);
});
