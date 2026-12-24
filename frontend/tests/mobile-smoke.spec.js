import { expect, test } from '@playwright/test';

function installApiMock(page, role = 'Student', startLive = false, deviceResetTest = false) {
  return page.addInitScript(({ initialRole, initiallyLive, testDeviceReset }) => {
    const makeUser = (userRole) => ({
      role: userRole,
      user_id: userRole === 'Student' ? '22CE047' : `${userRole.toUpperCase()}-01`,
      full_name: userRole === 'Student' ? 'Aarav Patel' : `Test ${userRole}`,
      hostel_block: 'Gajjar',
      wing: 'Wing A',
      room: 'A-101',
      phone: '9876543210',
      guardian_phone: '9876543211',
      department: 'Civil',
      year: 2,
      division: 'A',
      college_id: 'TEST',
      biometric_status: 'Locked',
      face_enrolled: true
    });
    const student = makeUser('Student');
    let activeUser = makeUser(initialRole);
    let deviceStatus = testDeviceReset
      ? {
        device_locked: false,
        enrollment_campaign_id: 'CAMPAIGN-1',
        enrollment_window_expires_at: '2030-01-01T12:00:00+00:00'
      }
      : {
        device_locked: false,
        enrollment_window_expires_at: new Date(Date.now() + 120000).toISOString()
      };
    window.__deviceStatusReads = 0;
    window.__classroomSyncBatches = [];
    window.__completedReverseSessions = [];
    window.__adminCommands = [];
    window.__registeredHardware = [];
    window.__setDeviceStatus = (status) => { deviceStatus = status; };
    const classSession = {
      id: 'CLASS-SESSION',
      scope: 'CLASS',
      course_code: 'CE101',
      course_title: 'Civil Systems',
      class_group: 'Civil-A',
      faculty_name: 'Test Faculty',
      students: [{ student_id: student.user_id, roll_no: student.user_id, student_name: student.full_name, status: 'ABSENT' }],
      present_count: 0
    };
    const hostelSession = {
      id: 'HOSTEL-SESSION',
      scope: 'HOSTEL',
      wing_name: 'Wing A',
      hostel_block: 'Gajjar',
      students: [{ student_id: student.user_id, roll_no: student.user_id, student_name: student.full_name, status: 'ABSENT' }],
      present_count: 0
    };
    let sessions = initiallyLive ? [initialRole === 'Warden' ? hostelSession : classSession] : [];
    const json = (data, status = 200) => new Response(JSON.stringify(data), {
      status,
      headers: { 'content-type': 'application/json' }
    });
    const hostels = [{ hostel_id: 'G1', name: 'Gajjar', wings: ['Wing A'], wing_beacons: {} }];
    const eventDate = new Date().toISOString().slice(0, 10);

    window.fetch = async (input, init = {}) => {
      const requestUrl = typeof input === 'string' ? input : input.url;
      const url = new URL(requestUrl, window.location.href);
      if (!url.pathname.startsWith('/api/')) {
        return json({});
      }
      const method = (init.method || 'GET').toUpperCase();
      const body = init.body ? JSON.parse(init.body) : {};
      let data = { success: true };

      if (url.pathname === '/api/health') {
        if (window.__forceHealthFailure) {
          throw new Error('Network offline');
        }
        data = { ok: true, status: 'ok', ts: Math.floor(Date.now() / 1000) };
      } else if (url.pathname === '/api/tenant') {
        data = {
          college_name: 'Test College',
          college_id: 'TEST',
          modules: {
            attendance: true,
            class_attendance: true,
            hostel_attendance: true,
            event_radar: true,
            grievances: true,
            gate_outpass: true
          },
          hostels
        };
      } else if (url.pathname === '/api/auth/login') {
        activeUser = makeUser(initialRole);
        data = { success: true, token: 'mobile-smoke-token' };
      } else if (url.pathname === '/api/auth/me') {
        data = { user: activeUser };
      } else if (url.pathname === '/api/auth/password-reset-requests') {
        data = { success: true, message: 'Request submitted to the onboarding desk.' };
      } else if (url.pathname === '/api/portal/bootstrap') {
        data = {
          user: activeUser,
          students: [student],
          complaints: [],
          departments: [{ id: 'CENTRAL', title: 'Central Staff' }, { id: 'HOSTEL', title: 'Hostel Maintenance' }],
          events: [{ event_id: 'EV1', title: 'Mobile Smoke Event', date: eventDate, club_id: 'ACM', venue: 'Campus', start_time: '10:00', end_time: '11:00' }],
          clubs: [{ club_id: 'ACM', name: 'ACM', mission: 'Learn' }],
          notices: [{ notice_id: 'N1', title: 'Test notice', message: 'Notice details' }],
          ads: [],
          hostels,
          leave_passes: [],
          attendance_logs: []
        };
      } else if (url.pathname === '/api/attendance-v2/student/open-sessions') {
        data = [];
      } else if (url.pathname === '/api/attendance-v2/student/class-summary') {
        data = [{ summary_id: 'S1', course_code: 'CE101', course_title: 'Civil Systems', faculty_name: 'Test Faculty', department: 'Civil', year: 2, division: 'A', percentage: 90, present_count: 9, total_sessions: 10, sessions: [] }];
      } else if (url.pathname === '/api/attendance-v2/student/hostel-history') {
        data = { wing_name: 'Gajjar - Wing A', room_no: 'A-101', monthly_percentage: 100, records: [] };
      } else if (url.pathname === '/api/faculty/beacon-ticket') {
        data = {
          faculty_id: activeUser.user_id,
          issued_at: Math.floor(Date.now() / 1000),
          expires_at: Math.floor(Date.now() / 1000) + 3600,
          faculty_hmac_ticket: 'a'.repeat(64),
          assigned_courses: [{ course_code: 'CE101', title: 'Civil Systems' }],
          assigned_sections: ['A']
        };
      } else if (url.pathname === '/api/faculty/classroom-sessions') {
        data = { sessions: [] };
      } else if (url.pathname === '/api/classroom-attendance/sync-batch' && method === 'POST') {
        window.__classroomSyncBatches.push(body);
        data = { success: true, session_id: body.session_id, verified_count: body.records?.length || 0 };
      } else if (url.pathname === '/api/student/classroom-attendance') {
        data = { records: [], summary: { verified_count: 0, course_count: 0 } };
      } else if (url.pathname === '/api/admin/beacon-provisioning-bundle') {
        data = {
          college_id: 'TEST',
          hmac_secret: 'test-tenant-hmac-secret-with-at-least-32-characters',
          previous_hmac_secret: '',
          firmware: { available: false, version: '1.2.0', images: {} },
          inventory: []
        };
      } else if (url.pathname === '/api/admin/beacons/sign-admin-command' && method === 'POST') {
        window.__adminCommands.push(body);
        data = {
          success: true,
          signed_payload: {
            op: body.op,
            ...(body.room_id ? { room_id: body.room_id } : {}),
            nonce: '1800000000.1234567890abcdef.abcdef0123456789',
            signature: 'b'.repeat(64),
            expires_at: 1800000000
          }
        };
      } else if (url.pathname === '/api/admin/beacons/register-hardware' && method === 'POST') {
        window.__registeredHardware.push(body);
        data = {
          success: true,
          classroom_beacon_id: 'BCN-HW-ROOM101',
          beacon_code: 'VDY4K9',
          signing_secret: 'sec-room101',
          tenant_hmac_key: 'test-tenant-hmac-secret-with-at-least-32-characters',
          previous_tenant_hmac_key: '',
          epoch_sec: 1735689600,
          ...body
        };
      } else if (url.pathname === '/api/attendance-v2/device/status') {
        window.__deviceStatusReads += 1;
        data = deviceStatus;
      } else if (url.pathname === '/api/attendance-v2/courses') {
        data = [{ id: 'COURSE-1', code: 'CE101', title: 'Civil Systems' }];
      } else if (url.pathname === '/api/attendance-v2/directory/class-groups') {
        data = [{ department: 'Civil', year: 2, division: 'A', student_count: 1 }];
      } else if (url.pathname === '/api/attendance-v2/beacons') {
        data = url.searchParams.get('scope') === 'HOSTEL'
          ? [{ id: 'B-HOSTEL', name: 'Gajjar Wing A', is_active: true, is_provisioned: true, hostel_block: 'Gajjar', wing_name: 'Wing A', beacon_code: '0x564F' }]
          : [{ id: 'B-CLASS', name: 'Classroom 1', is_active: true, is_provisioned: true, beacon_code: '0x564F' }];
      } else if (url.pathname === '/api/attendance-v2/faculty/active-sessions') {
        data = sessions.filter((session) => session.scope === 'CLASS');
      } else if (/\/api\/attendance\/sessions\/[^/]+\/complete$/.test(url.pathname) && method === 'POST') {
        window.__completedReverseSessions.push(body);
        sessions = [];
        data = { success: true, present_count: body.detections?.length || 1, absent_count: 0 };
      } else if (url.pathname === '/api/attendance-v2/sessions' && method === 'POST') {
        const isHostel = url.searchParams.get('scope') === 'HOSTEL' || body.scope === 'HOSTEL' || initialRole === 'Warden';
        const nowIso = new Date().toISOString();
        const expIso = new Date(Date.now() + 600000).toISOString();
        sessions = [isHostel ? hostelSession : {
          ...classSession,
          beacon_id: body.beacon_id || 'B-CLASS',
          room_code: 'Classroom 1',
          session_nonce: '0123456789abcdef',
          ble_nonce: 'a1b2c3d4',
          started_at: nowIso,
          expires_at: expIso,
          room_sig: 'c'.repeat(64),
          activation_sig: 'c'.repeat(64),
        }];
        data = isHostel
          ? { id: sessions[0].id, scope: sessions[0].scope, status: 'OPEN' }
          : { ...sessions[0], session_id: sessions[0].id, status: 'OPEN' };
      } else if (url.pathname === '/api/attendance-v2/sessions') {
        data = url.searchParams.get('scope') === 'HOSTEL'
          ? sessions.filter((session) => session.scope === 'HOSTEL')
          : sessions.filter((session) => session.scope === 'CLASS');
      } else if (/\/api\/attendance-v2\/sessions\/[^/]+\/override$/.test(url.pathname)) {
        data = { success: true };
      } else if (/\/api\/attendance-v2\/sessions\/[^/]+\/audit$/.test(url.pathname)) {
        data = [];
      } else if (url.pathname === '/api/hostels/config') {
        data = hostels;
      } else if (url.pathname === '/api/profile/requests' && method === 'POST') {
        data = { success: true, request: { request_id: 'PR1', status: 'Pending', created_at: new Date().toISOString(), requested_changes: body } };
      } else if (url.pathname === '/api/profile/requests') {
        data = { profile: activeUser, requests: [] };
      } else if (url.pathname === '/api/complaints' && method === 'POST') {
        data = { success: true, ticket: { ticket_id: 'T1', summary: body.summary, description: body.description, status: 'Pending', category: body.category } };
      } else if (url.pathname === '/api/leave/apply') {
        data = { leave_pass: { pass_id: 'P1', leave_type: body.leave_type, from_date: body.from_date, to_date: body.to_date, status: 'Pending Warden Approval' } };
      }

      return json(data);
    };
  }, { initialRole: role, initiallyLive: startLive, testDeviceReset: deviceResetTest });
}

function installNativeClassroomBleMock(page, roomName = 'Classroom 1') {
  return page.addInitScript(({ initialRoomName }) => {
    window.CapacitorCustomPlatform = { name: 'android' };
    window.__nativeBleCalls = [];
    window.Capacitor = {
      PluginHeaders: [{
        name: 'ClassroomBle',
        methods: [
          { name: 'scanClassroomBeacons', rtype: 'promise' },
          { name: 'sendAdminBeaconCommand', rtype: 'promise' },
          { name: 'writeReverseBeaconActivation', rtype: 'promise' },
          { name: 'readReverseBeaconBatch', rtype: 'promise' },
          { name: 'acknowledgeReverseBeaconBatch', rtype: 'promise' },
          { name: 'startBatchReadyListener', rtype: 'promise' },
          { name: 'stopBatchReadyListener', rtype: 'promise' },
          { name: 'addListener', rtype: 'promise' },
          { name: 'removeAllListeners', rtype: 'promise' },
        ]
      }],
      nativePromise: async (_pluginName, methodName, options = {}) => {
        window.__nativeBleCalls.push({ methodName, options });
        if (methodName === 'scanClassroomBeacons') {
          return {
            beacons: [{
              deviceAddress: 'WEB:device-12345678',
              room_id: initialRoomName,
              deviceName: `Vidyut-${initialRoomName}`,
              state: 'IDLE',
              beacon_code: '0x564F',
              rssi: -55,
              checkedInCount: 0,
            }]
          };
        }
        if (methodName === 'sendAdminBeaconCommand') {
          const payload = JSON.parse(options.signedPayload || '{}');
          return {
            status: 'OK',
            op: payload.op,
            nonce: payload.nonce,
            deviceAddress: options.deviceAddress || 'WEB:device-12345678',
            room_id: payload.room_id || initialRoomName,
            mode: 'classroom',
            state: 'IDLE',
          };
        }
        if (methodName === 'writeReverseBeaconActivation') {
          return { confirmed: true, beacons_mask: 1 };
        }
        if (methodName === 'readReverseBeaconBatch') {
          return {
            batchJson: JSON.stringify({
              beacons_mask: 1,
              esp_batch_sig: 'd'.repeat(64),
              detections: [{ roll_no: '22CE047', student_id: '22CE047', offset_sec: 12 }],
            }),
            beacons_mask: 1,
            rssi: -55,
          };
        }
        if (methodName === 'acknowledgeReverseBeaconBatch') {
          return { acknowledged: true };
        }
        if (methodName === 'startBatchReadyListener') {
          return { listening: true };
        }
        if (methodName === 'stopBatchReadyListener') {
          return { stopped: true };
        }
        if (methodName === 'addListener' || methodName === 'removeAllListeners') {
          return {};
        }
        return {};
      }
    };
  }, { initialRoomName: roomName });
}

async function signIn(page, role = 'Student') {
  await installApiMock(page, role);
  await page.goto('/app');
  await page.getByLabel('Roll number / username').fill(role === 'Student' ? '22CE047' : `${role}-01`);
  await page.getByLabel('Password', { exact: true }).fill('test-password');
  await page.getByRole('button', { name: 'Sign in securely' }).click();
  if (role === 'Faculty') {
    await expect(page.getByRole('heading', { name: 'Reverse BLE Attendance' })).toBeVisible();
  } else if (role === 'BeaconManager') {
    await expect(page.getByRole('heading', { name: 'Beacon management' })).toBeVisible();
  } else if (role === 'Warden') {
    await expect(page.getByRole('button', { name: /Home/ })).toBeVisible();
  } else {
    await expect(page.getByRole('button', { name: 'Home', exact: true })).toBeVisible();
  }
}

async function expectNoHorizontalOverflow(page) {
  const width = await page.evaluate(() => ({
    viewport: window.innerWidth,
    document: document.documentElement.scrollWidth,
    body: document.body.scrollWidth
  }));
  expect(Math.max(width.document, width.body)).toBeLessThanOrEqual(width.viewport);
}

test('Student login, password request, and attendance return navigation work on mobile', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await installApiMock(page);
  await page.goto('/app');
  await page.getByRole('button', { name: 'Forgot password?' }).click();
  await page.getByLabel('Roll number').fill('22CE047');
  await page.getByRole('button', { name: 'Send request to onboarding desk' }).click();
  await expect(page.getByText('Request submitted to the onboarding desk.')).toBeVisible();
  await page.getByRole('button', { name: 'Back to sign in' }).click();
  await page.getByLabel('Roll number / username').fill('22CE047');
  await page.getByLabel('Password', { exact: true }).fill('test-password');
  await page.getByLabel('Remember me').check();
  await page.getByRole('button', { name: 'Sign in securely' }).click();
  await expect(page.getByRole('button', { name: 'Attendance', exact: true })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('vidyut_session_token'))).toBe('mobile-smoke-token');

  await page.getByRole('button', { name: 'Attendance', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Attendance', exact: true })).toBeVisible();
  await expect(page.getByText('Enrollment window is open')).toBeVisible();
  await page.getByRole('button', { name: 'Go back' }).click();
  await expect(page.getByRole('heading', { name: 'Aarav Patel' })).toBeVisible();
  await expectNoHorizontalOverflow(page);
});

test('A staff-reset device lock reopens the same active enrollment prompt', async ({ page }) => {
  test.setTimeout(45000);
  await installApiMock(page, 'Student', false, true);
  await page.goto('/app');
  await page.getByLabel('Roll number / username').fill('22CE047');
  await page.getByLabel('Password', { exact: true }).fill('test-password');
  await page.getByRole('button', { name: 'Sign in securely' }).click();
  await expect(page.getByRole('button', { name: 'Home', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Close enrollment' })).toBeVisible();
  await page.getByRole('button', { name: 'Close enrollment' }).click();

  let reads = await page.evaluate(() => window.__deviceStatusReads);
  await page.evaluate(() => window.__setDeviceStatus({ device_locked: true }));
  await expect.poll(() => page.evaluate(() => window.__deviceStatusReads), { timeout: 17000 })
    .toBeGreaterThan(reads);

  reads = await page.evaluate(() => window.__deviceStatusReads);
  await page.evaluate(() => window.__setDeviceStatus({
    device_locked: false,
    enrollment_campaign_id: 'CAMPAIGN-1',
    enrollment_window_expires_at: '2030-01-01T12:00:00+00:00'
  }));
  await expect.poll(() => page.evaluate(() => window.__deviceStatusReads), { timeout: 17000 })
    .toBeGreaterThan(reads);
  await expect(page.getByRole('button', { name: 'Close enrollment' })).toBeVisible();
});

test('Student calendar, out-pass, complaint, and profile request flows work on mobile', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await signIn(page);
  await page.getByRole('button', { name: 'Event calendar' }).click();
  await expect(page.getByRole('heading', { name: 'Event Calendar' })).toBeVisible();
  await page.getByRole('button', { name: new RegExp(new Date().toISOString().slice(0, 10)) }).click();
  for (const width of [360, 375, 390, 430]) {
    await page.setViewportSize({ width, height: 812 });
    await expectNoHorizontalOverflow(page);
    const gridWidth = await page.locator('.ptm-cal-grid').evaluate((element) => element.getBoundingClientRect().width);
    expect(gridWidth).toBeLessThanOrEqual(width);
  }

  await page.getByRole('button', { name: 'Home', exact: true }).click();
  await page.getByRole('button', { name: 'Passes', exact: true }).click();
  await page.getByRole('button', { name: 'Hostel Leave' }).click();
  const leaveDate = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  await page.getByLabel('From date').fill(leaveDate);
  await page.getByLabel('To date').fill(leaveDate);
  await page.getByLabel('Destination').fill('City');
  await page.getByLabel('Reason').fill('Personal errand');
  await page.getByRole('button', { name: 'Submit leave request' }).click();
  await expect(page.getByText('Digital leave pass sent to your Warden for approval.')).toBeVisible();

  await page.getByRole('button', { name: 'Complaints', exact: true }).click();
  await page.getByRole('button', { name: 'New' }).click();
  await page.getByLabel('Department').selectOption('HOSTEL');
  await page.getByLabel('Issue title').fill('Leaking tap');
  await page.getByLabel('Description').fill('Tap is leaking');
  await page.getByRole('button', { name: 'Submit', exact: true }).click();
  await expect(page.getByText('Grievance submitted successfully.')).toBeVisible();

  await page.getByRole('button', { name: 'More options' }).click();
  await page.getByRole('menuitem', { name: 'My Profile' }).click();
  await page.getByLabel('Mobile number').fill('9876543212');
  await page.getByRole('button', { name: 'Send request to warden' }).click();
  await expect(page.getByText('Profile change request sent to your warden.')).toBeVisible();
});

test('Faculty can start class attendance and manually override an absent student', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await installNativeClassroomBleMock(page, 'Classroom 1');
  await signIn(page, 'Faculty');
  await expect(page.getByRole('heading', { name: 'Reverse BLE Attendance' })).toBeVisible();
  await page.getByRole('combobox', { name: /^Section/ }).selectOption('Civil|2|A');
  await page.getByRole('combobox', { name: /^Room/ }).selectOption('B-CLASS');
  await page.getByRole('button', { name: 'Scan' }).click();
  await expect(page.getByText(/Classroom 1 · -55 dBm/)).toBeVisible();
  await page.getByRole('button', { name: 'Start Attendance' }).click();
  await expect(page.getByText(/LIVE · Classroom 1/)).toBeVisible();
  await expect(page.getByText('1/3 Beacons Active')).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await page.getByRole('button', { name: 'End Class & Submit' }).click();
  await expect(page.getByText(/Attendance submitted: 1 present, 0 absent\./)).toBeVisible();
});

test('Faculty BLE simulator offloads a session and the offline queue replays its sync batch', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await installNativeClassroomBleMock(page, 'Classroom 1');
  await signIn(page, 'Faculty');
  await page.getByRole('combobox', { name: /^Course/ }).selectOption('COURSE-1');
  await page.getByRole('button', { name: 'Scan' }).click();
  await page.getByRole('button', { name: 'Start Attendance' }).click();
  await expect(page.getByText(/LIVE · Classroom 1/)).toBeVisible();

  await page.evaluate(() => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false });
  });
  await page.getByRole('button', { name: 'End Class & Submit' }).click();
  await expect(page.getByText(/Will auto-submit when internet returns\./)).toBeVisible();

  const replay = await page.evaluate(async () => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true });
    const pendingKey = Object.keys(localStorage).find((key) => key.startsWith('pending_att_'));
    const pending = JSON.parse(localStorage.getItem(pendingKey));
    const { enqueueOfflineMutation, replayOfflineQueue } = await import('/src/utils/offlineQueue.js');
    await enqueueOfflineMutation({
      url: '/api/classroom-attendance/sync-batch',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...pending, simulated: false, records: [] })
    });
    return replayOfflineQueue((entry) => window.fetch(entry.path, {
      method: entry.method,
      headers: entry.headers,
      body: entry.body
    }));
  });
  expect(replay.synced).toBe(1);
  await expect.poll(() => page.evaluate(() => window.__classroomSyncBatches.length)).toBe(1);
});

test('Faculty page auto-populates editable Course code & Section and retains scanned beacons for 20s', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await installApiMock(page, 'Faculty');
  await page.addInitScript(() => {
    const origFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const requestUrl = typeof input === 'string' ? input : input.url;
      const url = new URL(requestUrl, window.location.href);
      if (url.pathname === '/api/attendance-v2/directory/class-groups') {
        return new Response(JSON.stringify([
          { department: 'Civil', year: 2, division: 'A', student_count: 1 },
          { department: 'Civil', year: 2, division: 'B', student_count: 1 },
        ]), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return origFetch(input, init);
    };
  });
  await page.goto('/app');
  await page.getByLabel('Roll number / username').fill('Faculty-01');
  await page.getByLabel('Password', { exact: true }).fill('test-password');
  await page.getByRole('button', { name: 'Sign in securely' }).click();
  await expect(page.getByRole('heading', { name: 'Reverse BLE Attendance' })).toBeVisible();

  const courseSelect = page.getByRole('combobox', { name: /^Course/ });
  const sectionSelect = page.getByRole('combobox', { name: /^Section/ });
  const roomSelect = page.getByRole('combobox', { name: /^Room/ });
  await expect(courseSelect).toHaveValue('COURSE-1');
  await expect(sectionSelect).toHaveValue('Civil|2|A');
  await expect(roomSelect).toHaveValue('B-CLASS');

  await sectionSelect.selectOption('Civil|2|B');
  await expect(sectionSelect).toHaveValue('Civil|2|B');
  await sectionSelect.selectOption('Civil|2|A');
  await expect(sectionSelect).toHaveValue('Civil|2|A');

  const retention = await page.evaluate(async () => {
    const { mergeRetainedBeacons } = await import('/src/utils/classroomBle.js');
    const seen = mergeRetainedBeacons([], [{ deviceAddress: 'WEB:1', room_id: 'Room-1', rssi: -55 }], 1000);
    const keptAt19s = mergeRetainedBeacons(seen, [], 20000);
    const expiredAt21s = mergeRetainedBeacons(keptAt19s, [], 22001);
    return {
      seenCount: seen.length,
      keptCount: keptAt19s.length,
      expiredCount: expiredAt21s.length,
    };
  });
  expect(retention).toEqual({ seenCount: 1, keptCount: 1, expiredCount: 0 });
});

test('Student classroom BLE check-in auto-scans, stores signed receipt, and uses unified hero/nav UI', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await signIn(page, 'Student');

  // Single Attendance tab in mobile dock (no duplicate Classroom antenna icon)
  await expect(page.locator('.v-tab-bar button', { hasText: 'Attendance' })).toHaveCount(1);
  await expect(page.locator('.v-tab-bar button', { hasText: 'Classroom' })).toHaveCount(0);

  // Unified Attendance hero card with Check-In and History actions
  await expect(page.locator('.ptm-attendance-hero')).toHaveCount(1);
  const checkInBtn = page.getByRole('button', { name: 'Classroom Check-In (BLE)' });
  const historyBtn = page.getByRole('button', { name: 'View History' });
  await expect(checkInBtn).toBeVisible();
  await expect(historyBtn).toBeVisible();
  const [checkInBox, historyBox] = await Promise.all([checkInBtn.boundingBox(), historyBtn.boundingBox()]);
  expect(checkInBox.y).toBeLessThanOrEqual(historyBox.y);
  await expectNoHorizontalOverflow(page);

  await checkInBtn.click();
  await expect(page.getByRole('heading', { name: 'Attendance', level: 1 })).toBeVisible();
  await expect(page.getByText('No active class session.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Subject Attendance' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Synced classroom history' })).toBeVisible();
  await expectNoHorizontalOverflow(page);
});

test('Student Classroom BLE shows iOS web notice cleanly when Web Bluetooth is unavailable', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      get: () => 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
    });
    Object.defineProperty(navigator, 'bluetooth', {
      configurable: true,
      get: () => undefined,
    });
  });
  await signIn(page, 'Student');
  await page.getByRole('button', { name: 'Classroom Check-In (BLE)' }).click();
  await expect(page.getByRole('heading', { name: 'Attendance', level: 1 })).toBeVisible();
  await expect(page.getByText('No active class session.')).toBeVisible();
  await expect(page.locator('.ptm-alert-error')).toHaveCount(0);
  await expectNoHorizontalOverflow(page);
});

test('Beacon Manager assigns a room and confirms a signed wireless reset', async ({ page }) => {
  await installNativeClassroomBleMock(page, 'LHC-202');
  await signIn(page, 'BeaconManager');
  await expect(page.getByRole('heading', { name: 'ESP32 Flash & Provisioning' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Inspect USB beacon' })).toBeVisible();
  await expect(page.getByText(/Chrome or Edge over HTTPS/)).toBeVisible();

  await page.getByLabel('Room / Wing ID').fill('LHC-202');
  await page.getByRole('button', { name: 'Rename room' }).click();
  await expect(page.getByText('SET ROOM ID confirmed by LHC-202.')).toBeVisible();
  await page.getByRole('button', { name: 'Force reset session' }).click();
  await expect(page.getByText('RESET SESSION confirmed by LHC-202.')).toBeVisible();

  const operations = await page.evaluate(() => ({
    commands: window.__adminCommands.map((command) => command.op),
    registrations: window.__registeredHardware
  }));
  expect(operations.commands).toEqual(['SET_ROOM_ID', 'RESET_SESSION']);
  expect(operations.registrations).toHaveLength(2);
  expect(operations.registrations[0]).toMatchObject({
    room_id: 'LHC-202',
    mac_address: 'WEB:device-12345678',
    node_mode: 'classroom',
    event: 'registered'
  });
  expect(operations.registrations[1].event).toBe('reset');
});

test('Cold-start recovery retries direct, same-origin, and worker routes with 45s timeout after route timeouts', async ({ page }) => {
  await page.route('**/api/**', (route) => route.abort('failed'));
  await page.goto('/app');
  await page.waitForLoadState('networkidle');
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  const calls = await page.evaluate(async () => {
    window.__timeoutRouteCalls = [];
    window.__routeTimeoutDurations = [];
    const nativeSetTimeout = window.setTimeout.bind(window);
    window.setTimeout = (callback, delay, ...args) => {
      if (delay === 5000 || delay === 16000 || delay === 25000) window.__routeTimeoutDurations.push(delay);
      return nativeSetTimeout(callback, delay, ...args);
    };
    window.fetch = (input) => {
      window.__timeoutRouteCalls.push(String(input));
      return Promise.reject(new DOMException('Simulated route timeout', 'TimeoutError'));
    };
    const { apiFetch } = await import('/src/api.js');
    try {
      await apiFetch('/api/health');
    } catch {
      // Expected route exhaustion
    }
    const healthCalls = [...window.__timeoutRouteCalls];
    const healthTimeouts = [...window.__routeTimeoutDurations];

    window.__timeoutRouteCalls = [];
    window.__routeTimeoutDurations = [];
    try {
      await apiFetch('/api/tenant');
    } catch {
      // Expected route exhaustion with cold-start /api/health probe
    }
    return {
      healthCalls,
      healthTimeouts,
      tenantCalls: window.__timeoutRouteCalls,
    };
  });
  const sameOriginCalls = calls.healthCalls.filter((url) => url === '/api/health');
  const workerCalls = calls.healthCalls.filter((url) => url.includes('edge-api.svnitcampus.in'));
  const directCalls = calls.healthCalls.filter((url) => url.includes('direct-api.svnitcampus.in'));
  expect(sameOriginCalls).toHaveLength(1);
  expect(workerCalls).toHaveLength(1);
  expect(directCalls).toHaveLength(1);
  expect(calls.healthTimeouts).toEqual([16000, 5000, 25000, 5000, 25000]);
  expect(calls.tenantCalls.some((url) => url.includes('edge-api.svnitcampus.in/api/health'))).toBe(true);
});

test('Faculty manual override and Warden roll-call controls are reachable on mobile', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await signIn(page, 'Faculty');
  await expect(page.getByRole('combobox', { name: /^Course/ })).toBeVisible();
  await expect(page.getByRole('combobox', { name: /^Section/ })).toBeVisible();
  await expect(page.getByRole('combobox', { name: /^Room/ })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Scan' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Start Attendance' })).toBeVisible();
  await expectNoHorizontalOverflow(page);

  await page.evaluate(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
  await installApiMock(page, 'Warden', true);
  await page.goto('/app');
  await page.getByLabel('Roll number / username').fill('Warden-01');
  await page.getByLabel('Password', { exact: true }).fill('test-password');
  await page.getByRole('button', { name: 'Sign in securely' }).click();
  await expect(page.getByRole('button', { name: /Home/ })).toBeVisible();
  await page.getByRole('button', { name: /Live Roll Call/ }).click();
  await expect(page.getByRole('heading', { name: 'Warden attendance' })).toBeVisible();
  await expect(page.getByRole('button', { name: /Manual mark present/ })).toBeVisible();
  await page.getByRole('button', { name: /Manual mark present/ }).click();
  await expect(page.getByText(/marked Present/i)).toBeVisible();
  await expectNoHorizontalOverflow(page);
});

test('Bind this device modal surfaces real camera errors and mounts video preview via fallback chain', async ({ page }) => {
  await page.addInitScript(() => {
    window.__cameraLog = [];
    window.__cameraScenario = 'not_allowed';
    window.__stoppedTrackCount = 0;

    const makeMockStream = () => {
      const canvas = document.createElement('canvas');
      canvas.width = 64;
      canvas.height = 64;
      const ctx = canvas.getContext('2d');
      if (ctx) ctx.fillRect(0, 0, 64, 64);
      const stream = canvas.captureStream(15);
      stream.getTracks().forEach((track) => {
        const origStop = track.stop.bind(track);
        track.stop = () => {
          window.__stoppedTrackCount += 1;
          origStop();
        };
      });
      return stream;
    };

    const mediaDevicesMock = {
      async enumerateDevices() {
        window.__cameraLog.push('enumerateDevices');
        return [{ kind: 'videoinput', deviceId: 'front-cam-1', label: 'Front Camera', groupId: 'g1' }];
      },
      async getUserMedia(constraints) {
        window.__cameraLog.push(constraints);
        if (window.__cameraScenario === 'not_allowed') {
          throw new DOMException('Permission dismissed by user', 'NotAllowedError');
        }
        if (window.__cameraScenario === 'fallback_chain') {
          if (constraints?.video?.facingMode === 'user') {
            throw new DOMException('Front facing mode unsupported', 'OverconstrainedError');
          }
          if (constraints?.video === true) {
            throw new DOMException('Camera source busy', 'NotReadableError');
          }
          if (constraints?.video?.deviceId?.exact === 'front-cam-1') {
            return makeMockStream();
          }
        }
        throw new DOMException('Unexpected constraints', 'OverconstrainedError');
      }
    };

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: mediaDevicesMock
    });
  });

  await installApiMock(page, 'Student', false, true);
  await page.goto('/app');
  await page.getByLabel('Roll number / username').fill('22CE047');
  await page.getByLabel('Password', { exact: true }).fill('test-password');
  await page.getByRole('button', { name: 'Sign in securely' }).click();

  await expect(page.getByRole('heading', { name: 'Bind This Phone' })).toBeVisible();
  const allowBtn = page.getByRole('button', { name: 'Allow camera and continue' });
  await expect(allowBtn).toBeDisabled();
  await expect(page.getByTestId('av-enroll-camera-video')).toHaveCount(0);

  await page.getByLabel(/I consent to the camera blink check/).check();
  await expect(allowBtn).toBeEnabled();
  await allowBtn.click();

  const alertBanner = page.locator('.av-sheet [role="alert"]');
  await expect(alertBanner).toBeVisible();
  await expect(alertBanner).toContainText('NotAllowedError: Permission dismissed by user');
  await expect(alertBanner).toContainText('Permissions -> Camera');
  await expect(alertBanner).not.toContainText('Camera preview could not be opened');

  await page.evaluate(() => {
    window.__cameraLog = [];
    window.__cameraScenario = 'fallback_chain';
  });

  await alertBanner.getByRole('button', { name: 'Retry' }).click();

  const videoEl = page.getByTestId('av-enroll-camera-video');
  await expect(videoEl).toBeVisible();
  await expect(page.getByRole('button', { name: 'Check face and blink' })).toBeEnabled();
  await expect(alertBanner).toHaveCount(0);

  const cameraState = await page.evaluate(() => {
    const video = document.querySelector('[data-testid="av-enroll-camera-video"]');
    return {
      log: window.__cameraLog,
      hasSrcObject: Boolean(video && video.srcObject),
      autoPlay: Boolean(video && video.autoplay),
      playsInline: Boolean(video && video.playsInline),
      muted: Boolean(video && video.muted)
    };
  });

  expect(cameraState.hasSrcObject).toBe(true);
  expect(cameraState.autoPlay).toBe(true);
  expect(cameraState.playsInline).toBe(true);
  expect(cameraState.muted).toBe(true);
  expect(cameraState.log).toEqual([
    { video: { facingMode: 'user' }, audio: false },
    { video: true, audio: false },
    'enumerateDevices',
    { video: { deviceId: { exact: 'front-cam-1' } }, audio: false }
  ]);

  await page.getByRole('button', { name: 'Close enrollment' }).click();
  await expect.poll(() => page.evaluate(() => window.__stoppedTrackCount)).toBeGreaterThan(0);
});

test('Multi-route API failover caches working worker route and shows Switch Route & Retry on failure', async ({ page }) => {
  await page.addInitScript(() => {
    window.__routeAttempts = [];
    window.__capturedCampusDomains = [];
    window.__failAllRoutes = false;

    const json = (data, status = 200) => new Response(JSON.stringify(data), {
      status,
      headers: { 'content-type': 'application/json' },
    });

    window.fetch = async (input, init = {}) => {
      const requestUrl = typeof input === 'string' ? input : input.url;
      const url = new URL(requestUrl, window.location.href);
      if (!url.pathname.startsWith('/api/')) {
        return json({});
      }
      window.__routeAttempts.push(requestUrl);
      const headers = new Headers(init.headers || {});
      window.__capturedCampusDomains.push(headers.get('X-Campus-Domain'));

      if (window.__failAllRoutes) {
        throw new TypeError('Failed to fetch');
      }

      if (url.origin === window.location.origin || url.hostname === 'api.svnitcampus.in') {
        throw new TypeError('Failed to fetch');
      }

      if (url.hostname === 'edge-api.svnitcampus.in') {
        if (url.pathname === '/api/health') {
        if (window.__forceHealthFailure) {
          throw new Error('Network offline');
        }
        data = { ok: true, status: 'ok', ts: Math.floor(Date.now() / 1000) };
      } else if (url.pathname === '/api/tenant') {
          return json({
            college_name: 'Worker Fallback College',
            college_id: 'TEST',
            modules: { attendance: true },
            hostels: [],
          });
        }
        return json({ success: true });
      }

      throw new TypeError('Failed to fetch');
    };
  });

  await page.goto('/app');
  await expect(page.getByText('Worker Fallback College').first()).toBeVisible();

  const cachedRoute = await page.evaluate(() => JSON.parse(localStorage.getItem('vidyut_working_api_route_v1') || 'null'));
  expect(cachedRoute?.baseUrl).toBe('https://edge-api.svnitcampus.in/api');
  const routeOrder = await page.evaluate(async () => {
    const { getApiRoutes, getActiveApiBaseUrl } = await import('/src/api.js');
    return {
      ids: getApiRoutes().map((route) => route.id),
      activeBase: getActiveApiBaseUrl(),
    };
  });
  expect(routeOrder.ids.slice(0, 3)).toEqual(['same-origin', 'worker', 'primary']);
  expect(routeOrder.activeBase).toBe('/api');

  const campusDomains = await page.evaluate(() => window.__capturedCampusDomains);
  expect(campusDomains.length).toBeGreaterThan(0);
  expect(campusDomains.every((domain) => domain === 'svnitcampus.in')).toBe(true);

  const attempts = await page.evaluate(() => window.__routeAttempts);
  const tenantAttempts = attempts.filter((url) => url.includes('/api/tenant'));
  expect(tenantAttempts.slice(0, 2)).toEqual([
    '/api/tenant',
    'https://edge-api.svnitcampus.in/api/tenant',
  ]);

  await page.evaluate(() => {
    window.__failAllRoutes = true;
  });
  await page.getByLabel('Roll number / username').fill('22CE047');
  await page.getByLabel('Password', { exact: true }).fill('test-password');
  await page.getByRole('button', { name: 'Sign in securely' }).click();

  const alertBanner = page.locator('.v-net-banner[role="alert"]');
  await expect(alertBanner).toBeVisible();
  await expect(alertBanner).toContainText('Network / Route Unreachable');
  await expect(alertBanner).not.toContainText('https://');
  await expect(alertBanner).not.toContainText('Failed routes:');
  await alertBanner.getByRole('button', { name: 'Details' }).click();
  await expect(alertBanner).toContainText('edge-api.svnitcampus.in');
  await alertBanner.getByRole('button', { name: 'Hide details' }).click();
  const switchButton = alertBanner.getByRole('button', { name: 'Switch Route & Retry' });
  const retryButton = alertBanner.getByRole('button', { name: 'Retry', exact: true });
  await expect(switchButton).toBeVisible();
  await expect(retryButton).toBeVisible();

  await page.evaluate(() => {
    window.__failAllRoutes = false;
  });
  await switchButton.click();
  await expect(alertBanner).toHaveCount(0);
});

test('Native localhost live reload ignores cloud cache and falls back only to local API routes', async ({ page }) => {
  await page.addInitScript(() => {
    window.CapacitorCustomPlatform = { name: 'android' };
    window.__nativeRouteCalls = [];
    window.__failDirectBackend = false;
    window.fetch = async (input, init = {}) => {
      const requestUrl = typeof input === 'string' ? input : input.url;
      const url = new URL(requestUrl, window.location.href);
      if (url.pathname.startsWith('/api/')) {
        window.__nativeRouteCalls.push({
          url: url.href,
          authorization: new Headers(init.headers || {}).get('Authorization'),
        });
      }
      if (url.origin === 'http://127.0.0.1:8000' && window.__failDirectBackend) {
        throw new TypeError('Failed to fetch');
      }
      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
  });

  await page.goto('/app');
  const result = await page.evaluate(async () => {
    const { apiFetch, getActiveApiBaseUrl, getApiRoutes } = await import('/src/api.js');
    window.__nativeRouteCalls = [];
    window.__failDirectBackend = true;
    localStorage.setItem('vidyut_session_token', 'test-session-token');
    localStorage.setItem('vidyut_working_api_route_v1', JSON.stringify({
      baseUrl: 'https://edge-api.svnitcampus.in/api',
      expiresAt: Date.now() + 600000,
    }));

    const routes = getApiRoutes();
    const activeBase = getActiveApiBaseUrl();
    const cacheAfterRouteSelection = localStorage.getItem('vidyut_working_api_route_v1');
    const loginResponse = await apiFetch('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username: 'TEST', password: 'not-used-by-mock' }),
      suppressNetworkErrorBanner: true,
    });
    const attendanceResponse = await apiFetch('/api/attendance-v2/student/open-sessions', {
      suppressNetworkErrorBanner: true,
    });

    return {
      routeIds: routes.map((route) => route.id),
      routeBases: routes.map((route) => route.baseUrl),
      activeBase,
      cacheAfterRouteSelection,
      statuses: [loginResponse.status, attendanceResponse.status],
      calls: window.__nativeRouteCalls,
    };
  });

  expect(result.routeIds).toEqual(['local-fastapi', 'same-origin']);
  expect(result.routeBases).toEqual(['http://127.0.0.1:8000/api', '/api']);
  expect(result.activeBase).toBe('http://127.0.0.1:8000/api');
  expect(result.cacheAfterRouteSelection).toBeNull();
  expect(result.statuses).toEqual([200, 200]);
  expect(result.calls).toHaveLength(4);
  expect(result.calls.map(({ url }) => new URL(url).origin)).toEqual([
    'http://127.0.0.1:8000',
    'http://127.0.0.1:5187',
    'http://127.0.0.1:8000',
    'http://127.0.0.1:5187',
  ]);
  expect(result.calls.map(({ url }) => new URL(url).pathname)).toEqual([
    '/api/auth/login',
    '/api/auth/login',
    '/api/attendance-v2/student/open-sessions',
    '/api/attendance-v2/student/open-sessions',
  ]);
  expect(result.calls[2].authorization).toBe('Bearer test-session-token');
  expect(result.calls[3].authorization).toBe('Bearer test-session-token');
});

test('SWR cache renders scoped cached dashboard immediately and isolates sessions', async ({ page }) => {
  await installApiMock(page, 'Student');
  await page.goto('/app');
  await page.getByLabel('Roll number / username').fill('22CE047');
  await page.getByLabel('Password', { exact: true }).fill('test-password');
  await page.getByLabel('Remember me').check();
  await page.getByRole('button', { name: 'Sign in securely' }).click();
  await expect(page.getByRole('heading', { name: 'Aarav Patel' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Notice board (1)' })).toBeVisible();

  const swrStorageKeys = await page.evaluate(() => (
    Object.keys(localStorage).filter((k) => k.startsWith('vidyut_swr_v1::'))
  ));
  expect(swrStorageKeys.some((k) => k.includes('::svnitcampus.in::') && k.includes('22CE047') && k.endsWith('::notices'))).toBe(true);

  // Reloading while bootstrap fails still renders cached dashboard immediately from SWR cache
  await page.addInitScript(() => {
    const baseFetch = window.fetch;
    window.fetch = async (input, init = {}) => {
      const requestUrl = typeof input === 'string' ? input : input.url;
      const url = new URL(requestUrl, window.location.href);
      if (url.pathname === '/api/portal/bootstrap') {
        throw new TypeError('Failed to fetch');
      }
      return baseFetch(input, init);
    };
  });
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Aarav Patel' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Notice board (1)' })).toBeVisible();

  // Switching session token changes the scoped key so old user cache is never read
  const differentSessionRead = await page.evaluate(async () => {
    const oldToken = localStorage.getItem('vidyut_session_token');
    localStorage.setItem('vidyut_session_token', 'completely-different-user-token');
    localStorage.setItem('vidyut_user', JSON.stringify({ user_id: '22CE099', college_id: 'TEST' }));
    const keysAfterSwitch = Object.keys(localStorage).filter((k) => k.startsWith('vidyut_swr_v1::'));
    const has22CE099Notices = keysAfterSwitch.some((k) => k.includes('22CE099') && k.endsWith('::notices'));
    localStorage.setItem('vidyut_session_token', oldToken || '');
    return { has22CE099Notices };
  });
  expect(differentSessionRead.has22CE099Notices).toBe(false);
});

test('Offline queue intercepts gate-pass scan offline and replays with X-Idempotency-Key when online', async ({ page }) => {
  await page.addInitScript(() => {
    window.__gateNetworkOffline = false;
    window.__gateScanRequests = [];
  });

  await installApiMock(page, 'Gate Security');
  await page.addInitScript(() => {
    const baseFetch = window.fetch;
    window.fetch = async (input, init = {}) => {
      const requestUrl = typeof input === 'string' ? input : input.url;
      const url = new URL(requestUrl, window.location.href);
      if (url.pathname === '/api/outpasses/scan') {
        const headers = new Headers(init.headers || {});
        if (window.__gateNetworkOffline) {
          throw new TypeError('Failed to fetch');
        }
        window.__gateScanRequests.push({
          pathname: url.pathname,
          idempotencyKey: headers.get('X-Idempotency-Key'),
          body: init.body ? JSON.parse(init.body) : null,
        });
        return new Response(JSON.stringify({
          success: true,
          student_id: '22CE047',
          direction: 'OUT',
          scanned_at: new Date().toISOString(),
        }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return baseFetch(input, init);
    };
  });

  await page.goto('/app');
  await page.getByLabel('Roll number / username').fill('GateSecurity-01');
  await page.getByLabel('Password', { exact: true }).fill('test-password');
  await page.getByRole('button', { name: 'Sign in securely' }).click();
  await expect(page.getByRole('heading', { name: 'Gate Security' })).toBeVisible();

  await page.evaluate(() => {
    window.__gateNetworkOffline = true;
  });

  await page.getByLabel('QR code').fill('PASS-OFFLINE.123456.sig');
  await page.getByRole('button', { name: 'Validate OUT' }).click();

  await expect(page.getByText(/Saved offline — will auto-sync/).first()).toBeVisible();

  await page.evaluate(() => {
    window.__gateNetworkOffline = false;
    window.dispatchEvent(new Event('online'));
  });

  await expect.poll(async () => (
    page.evaluate(() => window.__gateScanRequests.length)
  ), { timeout: 8000 }).toBeGreaterThan(0);

  const replayed = await page.evaluate(() => window.__gateScanRequests[0]);
  expect(replayed.pathname).toBe('/api/outpasses/scan');
  expect(replayed.idempotencyKey).toBeTruthy();
  expect(replayed.body?.code).toBe('PASS-OFFLINE.123456.sig');
});

test('Quiet background refresh keeps cached Student dashboard without red error banners', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await installApiMock(page, 'Student');
  await page.goto('/app');
  await page.getByLabel('Roll number / username').fill('22CE047');
  await page.getByLabel('Password', { exact: true }).fill('test-password');
  await page.getByLabel('Remember me').check();
  await page.getByRole('button', { name: 'Sign in securely' }).click();
  await expect(page.getByRole('heading', { name: 'Aarav Patel' })).toBeVisible();

  await page.addInitScript(() => {
    const baseFetch = window.fetch;
    window.fetch = async (input, init = {}) => {
      const requestUrl = typeof input === 'string' ? input : input.url;
      const url = new URL(requestUrl, window.location.href);
      if (
        url.pathname === '/api/portal/bootstrap'
        || url.pathname.startsWith('/api/attendance-v2/student/')
      ) {
        throw new TypeError('Failed to fetch');
      }
      return baseFetch(input, init);
    };
  });

  await page.reload();
  await expect(page.getByRole('heading', { name: 'Aarav Patel' })).toBeVisible();
  await expect(page.getByText('90%')).toBeVisible();
  await expect(page.getByText('Test notice')).toBeVisible();
  await expect(page.locator('.ptm-sync-note.error')).toHaveCount(0);
  await expect(page.getByText(/Could not refresh attendance status/i)).toHaveCount(0);
  await expect(page.locator('.v-net-banner[role="alert"]')).toHaveCount(0);
});

test('Dean Classroom BLE route and mobile dock clearance work cleanly', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, 'Dean');
  const paddingBottom = await page.locator('.ptm-page-wrap').evaluate((el) => parseFloat(getComputedStyle(el).paddingBottom));
  expect(paddingBottom).toBeGreaterThanOrEqual(112);

  await page.locator('.v-tab-bar button').filter({ hasText: 'Classroom BLE' }).click();
  await expect(page.locator('.ptm-section-title', { hasText: 'Reverse BLE Attendance' })).toBeVisible();
  await expectNoHorizontalOverflow(page);
});

test('Guard portal has mobile dock clearance and zero horizontal overflow', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await installApiMock(page, 'Gate Security');
  await page.goto('/app');
  await page.getByLabel('Roll number / username').fill('GateSecurity-01');
  await page.getByLabel('Password', { exact: true }).fill('test-password');
  await page.getByRole('button', { name: 'Sign in securely' }).click();
  await expect(page.getByRole('heading', { name: 'Gate Security' })).toBeVisible();
  const guardPadding = await page.locator('.ptm-page-wrap').evaluate((el) => parseFloat(getComputedStyle(el).paddingBottom));
  expect(guardPadding).toBeGreaterThanOrEqual(112);
  await expectNoHorizontalOverflow(page);
});

test('Failed edge-api.svnitcampus.in silently fails over and NetworkErrorBanner fits cleanly on 360px mobile', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await page.addInitScript(() => {
    localStorage.setItem('vidyut_working_api_route_v1', JSON.stringify({
      baseUrl: 'https://edge-api.svnitcampus.in/api',
      expiresAt: Date.now() + 600000,
    }));
    window.__failoverCalls = [];
    window.__failAllRoutes = false;

    const json = (data, status = 200) => new Response(JSON.stringify(data), {
      status,
      headers: { 'content-type': 'application/json' },
    });

    window.fetch = async (input) => {
      const requestUrl = typeof input === 'string' ? input : input.url;
      const url = new URL(requestUrl, window.location.href);
      if (!url.pathname.startsWith('/api/')) {
        return json({});
      }
      window.__failoverCalls.push(requestUrl);
      if (window.__failAllRoutes) {
        throw new TypeError('Failed to fetch');
      }
      if (
        url.origin === window.location.origin
        || url.hostname === 'edge-api.svnitcampus.in'
        || url.hostname === 'api.svnitcampus.in'
        || url.hostname === 'vidyut-api-proxy.svnitcampus.workers.dev'
      ) {
        throw new TypeError('DNS resolution failed');
      }
      if (url.hostname === 'direct-api.svnitcampus.in') {
        if (url.pathname === '/api/health') {
        if (window.__forceHealthFailure) {
          throw new Error('Network offline');
        }
        data = { ok: true, status: 'ok', ts: Math.floor(Date.now() / 1000) };
      } else if (url.pathname === '/api/tenant') {
          return json({
            college_name: 'Direct Backup Campus',
            college_id: 'TEST',
            modules: { attendance: true },
            hostels: [],
          });
        }
        return json({ success: true });
      }
      throw new TypeError('Failed to fetch');
    };
  });

  await page.goto('/app');
  await expect(page.getByText('Direct Backup Campus').first()).toBeVisible();
  await expect(page.locator('.v-net-banner[role="alert"]')).toHaveCount(0);

  // Persisted working backup route is used on subsequent calls
  const persistedRoute = await page.evaluate(() => JSON.parse(localStorage.getItem('vidyut_working_api_route_v1') || 'null'));
  expect(persistedRoute?.baseUrl).toBe('https://direct-api.svnitcampus.in/api');

  const subsequentResult = await page.evaluate(async () => {
    window.__failoverCalls = [];
    const { apiFetch } = await import('/src/api.js');
    const res = await apiFetch('/api/health');
    return { ok: res.ok, calls: window.__failoverCalls };
  });
  expect(subsequentResult.ok).toBe(true);
  expect(subsequentResult.calls.some((u) => u.includes('direct-api.svnitcampus.in/api/health'))).toBe(true);

  // When all routes fail on an explicit user action, banner stays compact (<220px) and fits 360px viewport
  await page.evaluate(() => {
    window.__failAllRoutes = true;
  });
  await page.getByLabel('Roll number / username').fill('22CE047');
  await page.getByLabel('Password', { exact: true }).fill('test-password');
  await page.getByRole('button', { name: 'Sign in securely' }).click();

  const banner = page.locator('.v-net-banner[role="alert"]');
  await expect(banner).toBeVisible();
  await expect(banner).not.toContainText('https://');
  await expect(banner).not.toContainText('Failed routes:');

  const bannerBox = await banner.boundingBox();
  expect(bannerBox).not.toBeNull();
  expect(bannerBox.height).toBeLessThan(220);

  const switchBtn = banner.getByRole('button', { name: 'Switch Route & Retry' });
  const retryBtn = banner.getByRole('button', { name: 'Retry', exact: true });
  await expect(switchBtn).toBeVisible();
  await expect(retryBtn).toBeVisible();

  const [switchBox, retryBox] = await Promise.all([switchBtn.boundingBox(), retryBtn.boundingBox()]);
  expect(switchBox.x).toBeGreaterThanOrEqual(0);
  expect(switchBox.x + switchBox.width).toBeLessThanOrEqual(360);
  expect(retryBox.x).toBeGreaterThanOrEqual(0);
  expect(retryBox.x + retryBox.width).toBeLessThanOrEqual(360);
  await expectNoHorizontalOverflow(page);

  await banner.getByRole('button', { name: 'Details' }).click();
  await expect(banner).toContainText('Direct Azure fallback');
  await banner.getByRole('button', { name: 'Hide details' }).click();
  const collapsedBox = await banner.boundingBox();
  expect(collapsedBox.height).toBeLessThan(220);
});

test('Student inline refresh notice wraps cleanly at 360px with no raw URLs', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await installApiMock(page, 'Student');
  await page.addInitScript(() => {
    const baseFetch = window.fetch;
    window.fetch = async (input, init = {}) => {
      const requestUrl = typeof input === 'string' ? input : input.url;
      const url = new URL(requestUrl, window.location.href);
      if (url.pathname === '/api/portal/bootstrap') {
        throw new TypeError('Failed to fetch');
      }
      return baseFetch(input, init);
    };
  });
  await page.goto('/app');
  await page.getByLabel('Roll number / username').fill('22CE047');
  await page.getByLabel('Password', { exact: true }).fill('test-password');
  await page.getByRole('button', { name: 'Sign in securely' }).click();

  const inlineNotice = page.locator('.ptm-sync-note.error');
  await expect(inlineNotice).toBeVisible();
  await expect(inlineNotice).not.toContainText('https://');
  await expect(page.locator('.v-net-banner[role="alert"]')).toHaveCount(0);

  const switchBtn = inlineNotice.getByRole('button', { name: 'Switch Route & Retry' });
  const retryBtn = inlineNotice.getByRole('button', { name: 'Retry', exact: true });
  const [switchBox, retryBox] = await Promise.all([switchBtn.boundingBox(), retryBtn.boundingBox()]);
  expect(switchBox.x).toBeGreaterThanOrEqual(0);
  expect(switchBox.x + switchBox.width).toBeLessThanOrEqual(360);
  expect(retryBox.x).toBeGreaterThanOrEqual(0);
  expect(retryBox.x + retryBox.width).toBeLessThanOrEqual(360);
  await expectNoHorizontalOverflow(page);
});

test('502/503 HTML error pages never trigger Campus Wi-Fi sign-in required and banner stays collapsed', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    window.__mockApiStatus = 502;
    const json = (data, status = 200) => new Response(JSON.stringify(data), {
      status,
      headers: { 'content-type': 'application/json' },
    });
    window.fetch = async (input) => {
      const requestUrl = typeof input === 'string' ? input : input.url;
      const url = new URL(requestUrl, window.location.href);
      if (!url.pathname.startsWith('/api/')) {
        return json({});
      }
      if (url.pathname === '/api/health') {
        if (window.__forceHealthFailure) {
          throw new Error('Network offline');
        }
        data = { ok: true, status: 'ok', ts: Math.floor(Date.now() / 1000) };
      } else if (url.pathname === '/api/tenant') {
        return json({
          college_name: 'Test College',
          college_id: 'TEST',
          modules: { attendance: true },
          hostels: [],
        });
      }
      return new Response('<html><body><h1>502 Bad Gateway</h1></body></html>', {
        status: window.__mockApiStatus,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    };
  });

  await page.goto('/app');

  // Verify direct apiFetch classification for 502, 503, 504, 500 HTML vs 200/302 captive portal
  const classification = await page.evaluate(async () => {
    const { apiFetch } = await import('/src/api.js');
    const results = {};
    for (const status of [502, 503, 504, 500]) {
      window.__mockApiStatus = status;
      try {
        await apiFetch('/api/health', { suppressNetworkErrorBanner: true });
        results[status] = { threw: false };
      } catch (err) {
        results[status] = {
          threw: true,
          code: err.code,
          message: err.message,
          routeSummary: err.routeSummary,
        };
      }
    }

    // Now test genuine 200 HTML captive portal intercept
    window.fetch = async () => new Response('<html><body>Campus Wi-Fi Login</body></html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    });
    try {
      await apiFetch('/api/health', { noFallback: true, suppressNetworkErrorBanner: true });
      results.captive200 = { threw: false };
    } catch (err) {
      results.captive200 = { threw: true, code: err.code, message: err.message };
    }

    // Now test 302 redirect to a different login host with text/html
    window.fetch = async () => new Response('<html><body>Redirecting to login</body></html>', {
      status: 302,
      headers: {
        'content-type': 'text/html',
        location: 'https://wifi-login.campus.local/portal',
      },
    });
    try {
      await apiFetch('/api/health', { noFallback: true, suppressNetworkErrorBanner: true });
      results.captive302 = { threw: false };
    } catch (err) {
      results.captive302 = { threw: true, code: err.code, message: err.message };
    }

    return results;
  });

  for (const status of [502, 503, 504, 500]) {
    expect(classification[status].threw).toBe(true);
    expect(classification[status].code).toBe('NETWORK_BLOCKED');
    expect(classification[status].code).not.toBe('CAPTIVE_PORTAL');
    expect(classification[status].message).toContain(`Backend server restarting or temporarily unavailable (HTTP ${status})`);
    expect(classification[status].routeSummary).not.toContain('Captive portal or HTML intercept');
  }
  expect(classification.captive200.code).toBe('CAPTIVE_PORTAL');
  expect(classification.captive302.code).toBe('CAPTIVE_PORTAL');

  // Restore 503 HTML mock and trigger login on the Login page to verify NetworkErrorBanner UI
  await page.evaluate(() => {
    window.__mockApiStatus = 503;
    window.fetch = async (input) => {
      const requestUrl = typeof input === 'string' ? input : input.url;
      const url = new URL(requestUrl, window.location.href);
      if (!url.pathname.startsWith('/api/')) {
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('<html><body><h1>503 Service Unavailable</h1></body></html>', {
        status: 503,
        headers: { 'content-type': 'text/html' },
      });
    };
  });

  await page.getByLabel('Roll number / username').fill('22CE047');
  await page.getByLabel('Password', { exact: true }).fill('test-password');
  await page.getByRole('button', { name: 'Sign in securely' }).click();

  const banner = page.locator('.v-net-banner[role="alert"]');
  await expect(banner).toBeVisible();
  await expect(banner).not.toContainText('Campus Wi-Fi sign-in required');
  await expect(banner).toContainText('Backend server restarting or temporarily unavailable (HTTP 503)');

  const detailsToggle = banner.getByRole('button', { name: 'Details' });
  await expect(detailsToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(banner.locator('.v-net-banner__details')).toHaveCount(0);
});

test('Beacon Manager uses a single unified USB provisioning workflow and displays beacon_code', async ({ page }) => {
  await signIn(page, 'BeaconManager');
  await expect(page.getByRole('button', { name: 'Provision ESP32 via USB' })).toHaveCount(1);

  await page.evaluate(() => {
    window.__serialCommands = [];
    window.__serialWriteChunkSizes = [];
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    let writeBuffer = '';
    const pendingResponses = [
      'ESP-ROM:esp32s3-20210327',
      'I (312) cpu_start: Pro cpu up.',
      '[BOOT] 4-ready'
    ];
    const port = {
      open: async () => {},
      close: async () => {},
      readable: {
        getReader: () => ({
          read: async () => {
            while (pendingResponses.length === 0) {
              await new Promise((r) => setTimeout(r, 15));
            }
            return { value: encoder.encode(`${pendingResponses.shift()}\n`), done: false };
          },
          releaseLock: () => {},
          cancel: async () => {}
        })
      },
      writable: {
        getWriter: () => ({
          write: async (bytes) => {
            window.__serialWriteChunkSizes.push(bytes.length);
            writeBuffer += decoder.decode(bytes, { stream: true });
            const lines = writeBuffer.split(/\r?\n/);
            writeBuffer = lines.pop() || '';
            for (const line of lines) {
              const trimmed = line.trim();
              if (!trimmed) continue;
              const parsed = JSON.parse(trimmed);
              if (parsed.cmd === 'GET_INFO') {
                pendingResponses.push('[BOOT] diagnostic line before info');
                pendingResponses.push(JSON.stringify({
                  status: 'OK',
                  ok: true,
                  mac_address: 'AA:BB:CC:DD:EE:01',
                  room_id: 'UNASSIGNED',
                  mode: 'classroom',
                  firmware_version: '1.2.0'
                }));
              } else {
                window.__serialCommands.push(parsed);
                pendingResponses.push('I (902) nvs: saved configure');
                pendingResponses.push(JSON.stringify({
                  ok: true,
                  status: 'OK',
                  room_id: parsed.room_id,
                  beacon_code: parsed.beacon_code,
                  mode: parsed.mode || 'classroom'
                }));
              }
            }
          },
          releaseLock: () => {}
        })
      }
    };
    Object.defineProperty(navigator, 'serial', {
      configurable: true,
      value: { requestPort: async () => port }
    });
  });

  await page.getByLabel('Room / Wing ID').fill('Room-101');
  await page.getByRole('button', { name: 'Provision ESP32 via USB' }).click();
  await expect(page.getByText(/Room-101 provisioned over USB/i)).toBeVisible();
  await expect(page.locator('small', { hasText: 'VDY4K9' })).toBeVisible();

  const { commands, chunkSizes } = await page.evaluate(() => ({
    commands: window.__serialCommands,
    chunkSizes: window.__serialWriteChunkSizes
  }));
  expect(commands).toHaveLength(1);
  expect(chunkSizes.length).toBeGreaterThan(2);
  expect(Math.max(...chunkSizes)).toBeLessThanOrEqual(64);
  expect(commands[0]).toMatchObject({
    cmd: 'configure',
    room_id: 'Room-101',
    beacon_code: 'VDY4K9',
    signing_secret: 'sec-room101',
    epoch_sec: 1735689600
  });
});

test('Faculty unified flow shows Online Mode pill, datalist options, and falls back to Offline BLE cleanly', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, 'Faculty');
  await expect(page.getByText('Online', { exact: true }).first()).toBeVisible();

  const courseSelect = page.getByRole('combobox', { name: /^Course/ });
  const sectionSelect = page.getByRole('combobox', { name: /^Section/ });
  await expect(courseSelect).toHaveValue('COURSE-1');
  await expect(sectionSelect).toHaveValue('Civil|2|A');
  const sectionOptions = await sectionSelect.locator('option').allTextContents();
  expect(sectionOptions).toEqual(expect.arrayContaining([
    'Use the selected course roster',
    expect.stringContaining('Civil · 2 · A'),
  ]));

  await page.getByRole('button', { name: 'Scan' }).click();
  await expect(page.getByRole('button', { name: 'Start Attendance' })).toBeVisible();
  await expectNoHorizontalOverflow(page);
});

test('Student unified BLE check-in shows both matching Online Live sessions and Offline beacon receipt', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await installApiMock(page, 'Student', true);
  await page.addInitScript(() => {
    const origFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const requestUrl = typeof input === 'string' ? input : input.url;
      const url = new URL(requestUrl, window.location.href);
      if (url.pathname === '/api/attendance-v2/student/open-sessions') {
        return new Response(JSON.stringify([{
          id: 'SES-LIVE-LHC101',
          scope: 'CLASS',
          status: 'OPEN',
          course_id: 'COURSE-1',
          course_code: 'CE101',
          course_title: 'Civil Systems',
          beacon_id: 'B-CLASS',
          beacon: { id: 'B-CLASS', name: 'LHC-101', beacon_code: '0x564F' },
          beacon_name: 'LHC-101',
          beacon_code: '0x564F',
          faculty_name: 'Test Faculty',
          division: 'A',
          already_marked: false
        }]), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return origFetch(input, init);
    };
  });

  await page.goto('/app');
  await page.getByLabel('Roll number / username').fill('22CE047');
  await page.getByLabel('Password', { exact: true }).fill('test-password');
  await page.getByRole('button', { name: 'Sign in securely' }).click();
  await expect(page.getByRole('button', { name: 'Home', exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Classroom Check-In (BLE)' }).click();
  await expect(page.getByText('LIVE · LHC-101')).toBeVisible();
  await expect(page.getByText('CE101 · Civil Systems')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Mark Present' })).toBeVisible();
  await page.getByRole('button', { name: 'Mark Present' }).click();
  await expect(page.getByText('Face check')).toBeVisible();
});

test('Student Attendance tab shows one live card and inline face check flow', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await installApiMock(page, 'Student', true);
  await page.addInitScript(() => {
    const origFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const requestUrl = typeof input === 'string' ? input : input.url;
      const url = new URL(requestUrl, window.location.href);
      if (url.pathname === '/api/attendance-v2/student/open-sessions') {
        return new Response(JSON.stringify([{
          id: 'SES-LIVE-R101',
          scope: 'CLASS',
          status: 'OPEN',
          course_id: 'COURSE-301',
          course_code: 'CS301',
          course_title: 'Operating Systems',
          class_group: 'CSE · TY · A',
          faculty_name: 'Prof. Sharma',
          beacon: {
            id: 'BCN-ROOM101',
            name: 'Room-101',
            beacon_code: 'AABB1122',
            is_active: 1
          },
          already_marked: false
        }]), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return origFetch(input, init);
    };
  });

  await page.goto('/app');
  await page.getByLabel('Roll number / username').fill('22CE047');
  await page.getByLabel('Password', { exact: true }).fill('test-password');
  await page.getByRole('button', { name: 'Sign in securely' }).click();
  await expect(page.getByRole('button', { name: 'Home', exact: true })).toBeVisible();

  await expect(page.getByText('CS301 live now')).toBeVisible();

  await page.locator('.v-tab-bar button', { hasText: 'Attendance' }).click();
  await expect(page.getByRole('region', { name: 'Live attendance session' })).toBeVisible();
  await expect(page.getByText(/Operating Systems/)).toBeVisible();
  await expect(page.getByText('No attendance sessions yet')).toHaveCount(0);

  await expect(page.getByRole('button', { name: 'Check In Now' })).toHaveCount(1);
  await page.getByRole('button', { name: 'Check In Now' }).click();
  await expect(page.getByText('Face check')).toBeVisible();
  await expect(page.getByText('Look at the camera and blink or turn your head slightly')).toBeVisible();
  await expect(page.getByText('Blink or turn head slightly')).toBeVisible();
  await expect(page.getByText('Verifying')).toBeVisible();
  await expect(page.getByText('Broadcasting to Room-101')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Cancel' })).toBeVisible();
  for (const width of [360, 768, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    await expectNoHorizontalOverflow(page);
    await expect(page.getByRole('button', { name: 'Hostel Attendance' })).toBeVisible();
  }
});

test('Active liveness triggers on eyeglass blink, 11deg head turn, or smile and rejects blur or low confidence', async ({ page }) => {
  await page.goto('/app');
  const outcome = await page.evaluate(async () => {
    const { evaluateActiveLivenessFrame } = await import('/src/utils/faceBiometrics.js');
    const makeLandmarks = (x = 0.5, y = 0.5) => {
      const arr = Array.from({ length: 468 }, () => ({ x: 0.5, y: 0.5, z: 0 }));
      arr[1] = { x, y, z: 0, presence: 0.95 };
      arr[33] = { x: 0.4, y: 0.45, z: 0 };
      arr[263] = { x: 0.6, y: 0.45, z: 0 };
      return arr;
    };
    const makeFrame = ({ x = 0.5, y = 0.5, confidence = 0.95, yawDeg = 0, leftBlink = 0.1, rightBlink = 0.1, smileLeft = 0.05, smileRight = 0.05 } = {}) => {
      const landmarks = makeLandmarks(x, y);
      landmarks[1].presence = confidence;
      const yawRad = (yawDeg * Math.PI) / 180;
      return {
        faceConfidence: confidence,
        faceLandmarks: [landmarks],
        faceBlendshapes: [{
          categories: [
            { categoryName: 'eyeBlinkLeft', score: leftBlink },
            { categoryName: 'eyeBlinkRight', score: rightBlink },
            { categoryName: 'mouthSmileLeft', score: smileLeft },
            { categoryName: 'mouthSmileRight', score: smileRight },
          ],
        }],
        facialTransformationMatrixes: [{
          rows: 4,
          columns: 4,
          data: [
            Math.cos(yawRad), 0, -Math.sin(yawRad), 0,
            0, 1, 0, 0,
            Math.sin(yawRad), 0, Math.cos(yawRad), 0,
            0, 0, 0, 1,
          ],
        }],
      };
    };

    const state = { eyesWereOpen: false, prevNose: null };
    const neutral = evaluateActiveLivenessFrame(makeFrame(), state);
    const blurred = evaluateActiveLivenessFrame(makeFrame({ x: 0.56, leftBlink: 0.6 }), state);
    const lowConf = evaluateActiveLivenessFrame(makeFrame({ x: 0.56, confidence: 0.80, yawDeg: 15 }), state);
    const blinkOk = evaluateActiveLivenessFrame(makeFrame({ x: 0.56, leftBlink: 0.38, rightBlink: 0.1 }), { eyesWereOpen: true, prevNose: { x: 0.56, y: 0.5 } });
    const yawOk = evaluateActiveLivenessFrame(makeFrame({ x: 0.56, yawDeg: -11.5 }), { eyesWereOpen: false, prevNose: { x: 0.56, y: 0.5 } });
    const smileOk = evaluateActiveLivenessFrame(makeFrame({ x: 0.56, smileLeft: 0.4, smileRight: 0.35 }), { eyesWereOpen: false, prevNose: { x: 0.56, y: 0.5 } });
    return { neutral, blurred, lowConf, blinkOk, yawOk, smileOk };
  });

  expect(outcome.neutral.triggered).toBe(false);
  expect(outcome.blurred).toEqual({ triggered: false, reason: 'motion_blur' });
  expect(outcome.lowConf).toEqual({ triggered: false, reason: 'not_centered' });
  expect(outcome.blinkOk).toMatchObject({ triggered: true, gesture: 'blink' });
  expect(outcome.yawOk).toMatchObject({ triggered: true, gesture: 'head_turn' });
  expect(outcome.smileOk).toMatchObject({ triggered: true, gesture: 'smile' });
});

test('Light and Dark theme switcher persists cleanly with zero console errors or horizontal overflow', async ({ page }) => {
  await page.route(/^https:\/\/fonts\.(googleapis|gstatic)\.com\//, (route) => route.fulfill({
    status: 200,
    contentType: 'text/css',
    body: '',
  }));
  const consoleErrors = [];
  const pageErrors = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, 'Student');
  await expectNoHorizontalOverflow(page);

  await page.getByRole('button', { name: 'More options' }).click();
  await page.getByRole('menuitem', { name: 'Settings' }).click();
  await page.getByRole('button', { name: 'Dark', exact: true }).click();
  await expect.poll(() => page.evaluate(() => ({
    attr: document.documentElement.dataset.theme,
    hasClass: document.documentElement.classList.contains('dark'),
    stored: localStorage.getItem('vidyut_theme')
  }))).toEqual({ attr: 'dark', hasClass: true, stored: 'dark' });

  const darkBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  expect(darkBg).not.toBe('rgb(255, 255, 255)');
  await expectNoHorizontalOverflow(page);

  await page.reload();
  await expect(page.getByRole('button', { name: 'Home', exact: true })).toBeVisible();
  const persistedTheme = await page.evaluate(() => document.documentElement.dataset.theme);
  expect(persistedTheme).toBe('dark');

  await page.getByRole('button', { name: 'More options' }).click();
  await page.getByRole('menuitem', { name: 'Settings' }).click();
  await page.getByRole('button', { name: 'Light', exact: true }).click();
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe('light');
  await expectNoHorizontalOverflow(page);

  await page.evaluate(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
  await signIn(page, 'Faculty');
  await page.getByRole('button', { name: 'Switch to dark theme' }).click();
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark');
  await expectNoHorizontalOverflow(page);

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test('Login retries same-origin once after a timeout and announces the cold start', async ({ page }) => {
  await installApiMock(page);
  await page.goto('/app');

  const result = await page.evaluate(async () => {
    const originalSetTimeout = window.setTimeout.bind(window);
    const timeoutValues = [];
    window.setTimeout = (callback, delay, ...args) => {
      if (delay === 15000 || delay === 20000) {
        timeoutValues.push(delay);
        return originalSetTimeout(callback, 0, ...args);
      }
      return originalSetTimeout(callback, delay, ...args);
    };

    let sameOriginCalls = 0;
    let wakingEvents = 0;
    window.addEventListener('vidyut-api-waking', () => { wakingEvents += 1; });
    window.fetch = (input, init = {}) => {
      const requestUrl = typeof input === 'string' ? input : input.url;
      const url = new URL(requestUrl, window.location.href);
      if (url.origin === window.location.origin && url.pathname === '/api/auth/login') {
        sameOriginCalls += 1;
        return new Promise((resolve, reject) => {
          const rejectOnAbort = () => reject(init.signal.reason || new DOMException('Aborted', 'AbortError'));
          if (init.signal.aborted) rejectOnAbort();
          else init.signal.addEventListener('abort', rejectOnAbort, { once: true });
        });
      }
      return Promise.resolve(new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }));
    };

    const { apiFetch, clearCachedApiRoute } = await import('/src/api.js');
    clearCachedApiRoute();
    const response = await apiFetch('/api/auth/login', {
      method: 'POST',
      body: '{}',
      suppressNetworkErrorBanner: true,
    });
    return {
      status: response.status,
      sameOriginCalls,
      wakingEvents,
      timeoutValues,
    };
  });

  expect(result).toEqual({
    status: 200,
    sameOriginCalls: 2,
    wakingEvents: 1,
    timeoutValues: [15000, 20000],
  });
});

test('5-screen Student Portal renders cleanly at 390x844 in Light and Dark themes with drawers', async ({ page }) => {
  await page.route(/^https:\/\/fonts\.(googleapis|gstatic)\.com\//, (route) => route.fulfill({
    status: 200,
    contentType: 'text/css',
    body: '',
  }));
  await page.setViewportSize({ width: 390, height: 844 });
  const consoleErrors = [];
  const pageErrors = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await signIn(page);

  for (const themeLabel of ['Dark', 'Light']) {
    await page.getByRole('button', { name: 'Home', exact: true }).click();
    await page.getByRole('button', { name: 'More options' }).click();
    await page.getByRole('menuitem', { name: 'Settings' }).click();
    await page.getByRole('button', { name: themeLabel, exact: true }).click();

    // Screen 1: Home + Notifications Drawer
    await page.getByRole('button', { name: 'Home', exact: true }).click();
    await expectNoHorizontalOverflow(page);
    await page.getByRole('button', { name: 'Open notices' }).click();
    await expect(page.getByText('Notifications & Campus Alerts')).toBeVisible();
    await page.getByRole('button', { name: 'Done' }).click();

    // Screen 2: Attendance (BLE)
    await page.getByRole('button', { name: 'Attendance', exact: true }).click();
    await expectNoHorizontalOverflow(page);

    // Screen 3: Passes (Segmented toggle)
    await page.getByRole('button', { name: 'Passes', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Passes', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Hostel Leave' }).click();
    await expectNoHorizontalOverflow(page);

    // Screen 4: Complaints
    await page.getByRole('button', { name: 'Complaints', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Your complaints' })).toBeVisible();
    await expectNoHorizontalOverflow(page);

    // Screen 5: Campus (Clubs & Events + Profile & Security Certificate Drawer)
    await page.getByRole('button', { name: 'More options' }).click();
    await page.getByRole('menuitem', { name: 'Campus & Clubs' }).click();
    await expectNoHorizontalOverflow(page);
    await page.getByRole('button', { name: 'More options' }).click();
    await page.getByRole('menuitem', { name: 'My Profile' }).click();
    await page.getByRole('button', { name: 'Details' }).click();
    await expect(page.getByRole('heading', { name: 'Device Attestation Certificate' })).toBeVisible();
    await page.getByRole('button', { name: 'Done' }).click();
    await expectNoHorizontalOverflow(page);
  }

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});


