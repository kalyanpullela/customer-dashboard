// verify_audit_fixes.js
// Automated verification suite for the findings in Scope & methodology.md
const http = require('http');
const { dbGet, dbRun, dbAll, hashPassword, verifyPassword } = require('./database');
const milestoneService = require('./services/milestoneService');
const importExportService = require('./services/importExportService');

const BASE_URL = 'http://localhost:3000';

function request(path, options = {}, body = null) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, BASE_URL);
    const reqOptions = {
      method: options.method || 'GET',
      headers: options.headers || {},
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search
    };

    if (body && typeof body === 'object') {
      body = JSON.stringify(body);
      reqOptions.headers['Content-Type'] = 'application/json';
    }

    const req = http.request(reqOptions, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        let json = null;
        try {
          json = JSON.parse(data);
        } catch (e) {
          json = data;
        }
        resolve({ status: res.statusCode, headers: res.headers, body: json, raw: data });
      });
    });

    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function runTests() {
  console.log('🚀 Starting Audit Fixes Verification Suite...\n');
  let passed = 0;
  let failed = 0;

  function assert(condition, message, details = '') {
    if (condition) {
      console.log(`✅ PASS: ${message}`);
      passed++;
    } else {
      console.error(`❌ FAIL: ${message} ${details ? '(' + details + ')' : ''}`);
      failed++;
    }
  }

  try {
    // 1. Password Hashing in DB
    console.log('--- Suite 1: Password Security & Storage (H2) ---');
    const adminUser = await dbGet('SELECT * FROM staff_users WHERE username = ?', ['admin']);
    assert(adminUser && adminUser.password_hash.startsWith('pbkdf2$100000$'), 'Default admin password hashed with salted PBKDF2 (100k iterations)');
    const staffUser = await dbGet('SELECT * FROM staff_users WHERE username = ?', ['staff']);
    assert(staffUser && staffUser.password_hash.startsWith('pbkdf2$100000$'), 'Default staff password hashed with salted PBKDF2');

    // 2. Authentication Gate & RBAC (C1)
    console.log('\n--- Suite 2: Authentication & RBAC Enforcement (C1) ---');
    const unauthUsers = await request('/api/staff-users');
    assert(unauthUsers.status === 401, 'GET /api/staff-users without token returns 401 Unauthorized');

    const unauthSettingsPost = await request('/api/settings', { method: 'POST' }, { tier_3_reward: 'test' });
    assert(unauthSettingsPost.status === 401, 'POST /api/settings without token returns 401 Unauthorized');

    const unauthClaim = await request('/api/customers/1/claim', { method: 'POST' }, { tier: 3 });
    assert(unauthClaim.status === 401, 'POST /api/customers/:id/claim without token returns 401 Unauthorized');

    // Login as admin
    const adminLogin = await request('/api/auth/login', { method: 'POST' }, { username: 'admin', password: 'admin123' });
    assert(adminLogin.status === 200 && adminLogin.body.token && adminLogin.body.user.role === 'admin', 'Login as admin succeeds with valid token and role', JSON.stringify(adminLogin.body));
    const adminToken = adminLogin.body?.token;

    // Login as staff
    const staffLogin = await request('/api/auth/login', { method: 'POST' }, { username: 'staff', password: 'staff123' });
    assert(staffLogin.status === 200 && staffLogin.body.token && staffLogin.body.user.role === 'staff', 'Login as staff succeeds with valid token and role', JSON.stringify(staffLogin.body));
    const staffToken = staffLogin.body?.token;

    // Login as support (viewer)
    const viewerLogin = await request('/api/auth/login', { method: 'POST' }, { username: 'support', password: 'view123' });
    assert(viewerLogin.status === 200 && viewerLogin.body.token && viewerLogin.body.user.role === 'viewer', 'Login as support succeeds with viewer role', JSON.stringify(viewerLogin.body));
    const viewerToken = viewerLogin.body?.token;

    // RBAC: Staff user management restricted to admin
    const staffCreateByStaff = await request('/api/staff-users', {
      method: 'POST',
      headers: { Authorization: `Bearer ${staffToken}` }
    }, { username: 'test_substaff', password: 'password123', role: 'staff' });
    assert(staffCreateByStaff.status === 403, 'POST /api/staff-users with staff token returns 403 Forbidden');

    const staffCreateByAdmin = await request('/api/staff-users', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` }
    }, { username: 'test_substaff', password: 'password123', role: 'staff' });
    assert(staffCreateByAdmin.status === 200 || staffCreateByAdmin.body?.success, 'POST /api/staff-users with admin token succeeds');

    // RBAC: Viewer cannot claim rewards or add purchases
    const viewerClaim = await request('/api/customers/1/claim', {
      method: 'POST',
      headers: { Authorization: `Bearer ${viewerToken}` }
    }, { tier: 3 });
    assert(viewerClaim.status === 403, 'POST /api/customers/:id/claim with viewer token returns 403 Forbidden');

    // 3. Secret Token Masking (C3)
    console.log('\n--- Suite 3: Secret Token Masking (C3) ---');
    await dbRun("INSERT OR REPLACE INTO settings (key, value) VALUES ('shopify_access_token', 'shpat_secret1234567890')");

    const adminSettings = await request('/api/settings', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert(adminSettings.status === 200 && adminSettings.body.shopify_access_token === '••••••••••••••••', 'Admin settings response masks shopify_access_token');

    const viewerSettings = await request('/api/settings', {
      headers: { Authorization: `Bearer ${viewerToken}` }
    });
    assert(viewerSettings.status === 200 && viewerSettings.body.shopify_access_token === undefined, 'Viewer settings response completely omits shopify_access_token');

    // 4. SSRF Validation on Google Sheets (H1)
    console.log('\n--- Suite 4: SSRF Protection on Google Sheets (H1) ---');
    const ssrfLoopback = await request('/api/import/google-sheets', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` }
    }, { url: 'http://127.0.0.1:3000/api/settings' });
    assert(ssrfLoopback.status === 400 && ssrfLoopback.body?.error?.includes('Google Sheets URL'), 'Google Sheets sync rejects loopback/private IP URL');

    const ssrfExternal = await request('/api/import/google-sheets', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` }
    }, { url: 'http://attacker-controlled-site.com/malicious.csv' });
    assert(ssrfExternal.status === 400 && ssrfExternal.body?.error?.includes('Google Sheets URL'), 'Google Sheets sync rejects non-Google domain');

    // 5. Cron Syntax Validation & Boot Crash Resilience (H5)
    console.log('\n--- Suite 5: Cron Syntax Validation & Scheduler (H5) ---');
    const invalidCron = await request('/api/sync/schedule', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` }
    }, { cron: 'not_a_valid_cron' });
    assert(invalidCron.status === 400 && invalidCron.body?.error?.includes('Invalid cron expression'), 'Invalid cron expression rejected with 400 Bad Request');

    const validCron = await request('/api/sync/schedule', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` }
    }, { cron: '0 2 * * *' });
    assert(validCron.status === 200 && validCron.body?.success, 'Valid cron expression accepted and scheduled');

    // 6. Data Mutation Atomicity & Rollback (C2)
    console.log('\n--- Suite 6: Data Mutation Atomicity & Rollback (C2) ---');
    // Create a temporary customer for atomicity test
    const testCustRes = await dbRun(`
      INSERT INTO customers (shopify_customer_id, first_name, last_name, email, total_orders, total_spent, current_cycle_orders, current_cycle_number)
      VALUES ('test_atomicity_1', 'Atomic', 'Tester', 'atomic@example.com', 2, 50.0, 2, 1)
    `);
    const testCustId = testCustRes.lastID;

    // Add first order
    await milestoneService.addOrder(testCustId, {
      shopify_order_id: 'order_atom_101',
      total_price: 25.0,
      order_name: 'Order #101'
    });

    let customerAfterFirst = await dbGet('SELECT total_orders, total_spent, current_cycle_orders FROM customers WHERE id = ?', [testCustId]);
    assert(customerAfterFirst.total_orders === 3 && customerAfterFirst.total_spent === 75.0, 'First order increments total_orders to 3 and spend to 75');

    // Try adding duplicate order_id
    let duplicateFailed = false;
    try {
      await milestoneService.addOrder(testCustId, {
        shopify_order_id: 'order_atom_101', // duplicate!
        total_price: 25.0,
        order_name: 'Order #101'
      });
    } catch (err) {
      duplicateFailed = true;
    }
    assert(duplicateFailed, 'Duplicate order ID threw error as expected');

    let customerAfterDuplicate = await dbGet('SELECT total_orders, total_spent, current_cycle_orders FROM customers WHERE id = ?', [testCustId]);
    assert(customerAfterDuplicate.total_orders === 3 && customerAfterDuplicate.total_spent === 75.0, 'Transaction rolled back: customer total_orders and spend remained intact without orphan increment');

    // Clean up test customer
    await dbRun('DELETE FROM orders WHERE customer_id = ?', [testCustId]);
    await dbRun('DELETE FROM customers WHERE id = ?', [testCustId]);

    // 7. CSV Formula Injection Sanitization (M1)
    console.log('\n--- Suite 7: CSV Formula Injection Sanitization (M1) ---');
    const sanitizedEqual = importExportService.sanitizeCsvValue('=cmd|"/c calc"!A0');
    assert(sanitizedEqual.startsWith('"\'='), 'CSV formula starting with "=" is prefixed with apostrophe inside quotes');

    const sanitizedPlus = importExportService.sanitizeCsvValue('+123456');
    assert(sanitizedPlus.startsWith('"\'+'), 'CSV formula starting with "+" is prefixed with apostrophe inside quotes');

    const sanitizedAt = importExportService.sanitizeCsvValue('@SUM(A1:A10)');
    assert(sanitizedAt.startsWith('"\'@'), 'CSV formula starting with "@" is prefixed with apostrophe inside quotes');

    const safeValue = importExportService.sanitizeCsvValue('John Doe');
    assert(safeValue === '"John Doe"', 'Normal string enclosed in CSV quotes without prepended apostrophe');

    // 8. Multi-Sheet Filtered Export Isolation (M2)
    console.log('\n--- Suite 8: Multi-Sheet Filtered Export Isolation (M2) ---');
    const XLSX = require('xlsx');
    const excelBuffer = await importExportService.generateExcelExport({ search: 'sarah' });
    const wb = XLSX.read(excelBuffer, { type: 'buffer' });
    
    const customersSheet = wb.Sheets['Loyalty Customers'];
    const ordersSheet = wb.Sheets['Orders History'];
    const redemptionsSheet = wb.Sheets['Reward Redemptions'];

    const customerRows = XLSX.utils.sheet_to_json(customersSheet);
    const orderRows = XLSX.utils.sheet_to_json(ordersSheet);
    const redemptionRows = XLSX.utils.sheet_to_json(redemptionsSheet);

    const customerEmails = new Set(customerRows.map(c => c['Email']?.toLowerCase()));
    
    let allOrdersBelongToFiltered = true;
    for (const o of orderRows) {
      if (o['Customer Email'] && !customerEmails.has(o['Customer Email'].toLowerCase())) {
        allOrdersBelongToFiltered = false;
        break;
      }
    }

    let allRedemptionsBelongToFiltered = true;
    for (const r of redemptionRows) {
      if (r['Customer Email'] && !customerEmails.has(r['Customer Email'].toLowerCase())) {
        allRedemptionsBelongToFiltered = false;
        break;
      }
    }

    assert(customerRows.length > 0, `Filtered export found ${customerRows.length} customers matching "sarah"`);
    assert(allOrdersBelongToFiltered, 'All rows in "Orders History" strictly belong to filtered customers');
    assert(allRedemptionsBelongToFiltered, 'All rows in "Reward Redemptions" strictly belong to filtered customers');

    // 9. Login Rate Limiting (H3)
    console.log('\n--- Suite 9: Rate Limiting on Login (H3) ---');
    const rateLimitUser = 'rate_limit_test_user_unique_' + Date.now();
    let hitRateLimit = false;
    for (let i = 0; i < 7; i++) {
      const res = await request('/api/auth/login', { method: 'POST' }, { username: rateLimitUser, password: 'wrongpassword' });
      if (res.status === 429) {
        hitRateLimit = true;
        break;
      }
    }
    assert(hitRateLimit, 'Consecutive failed login attempts are rate limited with 429 Too Many Requests');

    // 10. Tier Input Validation (H6)
    console.log('\n--- Suite 10: Strict Milestone Tier Validation (H6) ---');
    let invalidTierRejected = false;
    try {
      await milestoneService.claimReward(1, 5, 'Staff manual', 'staff');
    } catch (e) {
      invalidTierRejected = e.message.includes('Invalid tier');
    }
    assert(invalidTierRejected, 'Attempting to claim an arbitrary tier (e.g. tier 5) is rejected');

    console.log('\n===============================================================');
    console.log(`VERIFICATION SUMMARY: ${passed} PASSED, ${failed} FAILED`);
    console.log('===============================================================');
    process.exit(failed > 0 ? 1 : 0);

  } catch (err) {
    console.error('Fatal error during verification:', err);
    process.exit(1);
  }
}

runTests();
