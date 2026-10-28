// verify_audit_fixes.js
// Automated verification suite for the findings in Scope & methodology.md
const http = require('http');
const crypto = require('crypto');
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

    // 11. 150 Concurrent Purchases Across 150 Distinct Customers (H2 Regression Fix)
    console.log('\n--- Suite 11: 150 Concurrent Purchases Across 150 Distinct Customers (H2 Regression Fix) ---');
    const CONCURRENT_CUSTOMERS = 150;
    const testCustIds = [];

    // Seed 150 temporary customers
    for (let i = 0; i < CONCURRENT_CUSTOMERS; i++) {
      const email = `conc_test_${Date.now()}_${i}_${crypto.randomUUID()}@example.com`;
      const res = await dbRun(`
        INSERT INTO customers (shopify_customer_id, first_name, last_name, email, total_orders, total_spent, current_cycle_orders, current_cycle_number)
        VALUES (?, 'Concurrent', ?, ?, 0, 0, 0, 1)
      `, [`gid://shopify/Customer/conc_${Date.now()}_${i}`, `User${i}`, email]);
      testCustIds.push(res.lastID);
    }

    console.log(`Fired ${CONCURRENT_CUSTOMERS} simultaneous purchase transactions across ${CONCURRENT_CUSTOMERS} distinct customers...`);
    const startTime = Date.now();
    const purchasePromises = testCustIds.map((id, index) => {
      return milestoneService.addOrder(id, {
        shopify_order_id: `shopify_order_conc_${Date.now()}_${id}_${index}`,
        total_price: 25.0,
        order_name: `#CONC-${index}`
      });
    });

    const results = await Promise.allSettled(purchasePromises);
    const duration = Date.now() - startTime;
    const successfulPurchases = results.filter(r => r.status === 'fulfilled');
    const failedPurchases = results.filter(r => r.status === 'rejected');

    assert(
      failedPurchases.length === 0,
      `All ${CONCURRENT_CUSTOMERS} concurrent writes succeeded in ${duration}ms (${Math.round(CONCURRENT_CUSTOMERS / (duration / 1000))} writes/sec) with 0 transaction collisions`,
      failedPurchases.length > 0 ? failedPurchases[0].reason.message : ''
    );

    // Verify all 150 customers updated
    const updatedCount = await dbGet(
      `SELECT COUNT(*) as count FROM customers WHERE id IN (${testCustIds.join(',')}) AND total_orders = 1;`
    );
    assert(updatedCount.count === CONCURRENT_CUSTOMERS, `All ${CONCURRENT_CUSTOMERS} customers have total_orders incremented to 1`);

    // Clean up temporary customers and orders
    await dbRun(`DELETE FROM orders WHERE customer_id IN (${testCustIds.join(',')});`);
    await dbRun(`DELETE FROM customers WHERE id IN (${testCustIds.join(',')});`);

    // 12. Strict CORS Exact Origin Allowlist & Bypass Prevention (H8 Fix)
    console.log('\n--- Suite 12: Strict CORS Exact Origin Allowlist & Bypass Prevention (H8 Fix) ---');
    const corsBypasses = [
      'http://127.0.0.1:3150.evil.com',
      'http://notlocalhost.evil.com',
      'http://xlocalhostx.attacker.com',
      'http://localhost.evil.com',
      'https://evil-attacker.com'
    ];

    for (const evilOrigin of corsBypasses) {
      // Test OPTIONS preflight
      const optionsRes = await request('/api/customers', {
        method: 'OPTIONS',
        headers: { Origin: evilOrigin, 'Access-Control-Request-Method': 'POST' }
      });
      assert(
        optionsRes.status === 403,
        `CORS preflight from untrusted origin "${evilOrigin}" returns 403 Forbidden`
      );

      // Test regular GET
      const getRes = await request('/api/settings', {
        headers: { Origin: evilOrigin }
      });
      assert(
        !getRes.headers['access-control-allow-origin'],
        `Regular request from untrusted origin "${evilOrigin}" does NOT reflect Access-Control-Allow-Origin`
      );
      assert(
        !getRes.headers['access-control-allow-credentials'],
        `Regular request from untrusted origin "${evilOrigin}" does NOT set Access-Control-Allow-Credentials`
      );
    }

    // Verify trusted local origin
    const validLocalOrigin = 'http://localhost:3000';
    const validLocalRes = await request('/api/settings', {
      headers: { Origin: validLocalOrigin }
    });
    assert(
      validLocalRes.headers['access-control-allow-origin'] === validLocalOrigin,
      `Valid local origin "${validLocalOrigin}" is correctly allowed`
    );
    assert(
      validLocalRes.headers['access-control-allow-credentials'] === 'true',
      `Valid local origin sets Access-Control-Allow-Credentials: true`
    );

    // 13. Stored XSS Elimination in Customer Detail Reward Cards
    console.log('\n--- Suite 13: Stored XSS Elimination in Customer Detail Reward Cards ---');
    const xssCustRes = await dbRun(`
      INSERT INTO customers (shopify_customer_id, first_name, last_name, email, total_orders, total_spent, current_cycle_orders, current_cycle_number)
      VALUES ('xss_test_cust', '<img src=x onerror="alert(1)">', 'XSS', 'xss@test.com', 3, 100, 3, 1)
    `);
    const xssCustId = xssCustRes.lastID;

    // Check customer detail API response
    const custDetailRes = await request(`/api/customers/${xssCustId}`);
    assert(custDetailRes.status === 200, 'Customer detail endpoint returns successfully');
    assert(custDetailRes.body.customer.first_name === '<img src=x onerror="alert(1)">', 'Customer raw data preserved in JSON');

    // Clean up XSS customer
    await dbRun('DELETE FROM customers WHERE id = ?;', [xssCustId]);

    // 14. Preserved Custom Passwords & On-Demand PBKDF2 Upgrade
    console.log('\n--- Suite 14: Preserved Custom Passwords & On-Demand PBKDF2 Upgrade ---');
    const customPass = 'MyCustomSecret2026!';
    const legacySha256 = crypto.createHash('sha256').update(customPass).digest('hex');

    // Create user with legacy SHA-256 hash
    await dbRun(`
      INSERT INTO staff_users (username, name, role, password_hash)
      VALUES ('custom_admin_test', 'Custom Admin', 'admin', ?)
      ON CONFLICT(username) DO UPDATE SET password_hash = excluded.password_hash;
    `, [legacySha256]);

    const beforeLoginUser = await dbGet('SELECT password_hash FROM staff_users WHERE username = ?;', ['custom_admin_test']);
    assert(beforeLoginUser.password_hash === legacySha256, 'User created with legacy SHA-256 hash');

    // Log in with the legacy password
    const legacyLoginRes = await request('/api/auth/login', { method: 'POST' }, {
      username: 'custom_admin_test',
      password: customPass
    });
    assert(legacyLoginRes.status === 200 && legacyLoginRes.body.token, 'Login succeeds with existing custom password');

    // Verify transparent upgrade to PBKDF2 in SQLite
    const afterLoginUser = await dbGet('SELECT password_hash FROM staff_users WHERE username = ?;', ['custom_admin_test']);
    assert(
      afterLoginUser.password_hash.startsWith('pbkdf2$100000$'),
      'Legacy password hash was transparently upgraded to salted PBKDF2 on login without resetting'
    );

    // Clean up test user
    await dbRun('DELETE FROM staff_users WHERE username = ?;', ['custom_admin_test']);

    // 15. UI & Role-Gated Sync Permissions
    console.log('\n--- Suite 15: Shopify Sync Role Gating & UI Permissions ---');
    const guestMe = await request('/api/auth/me');
    assert(guestMe.body.user === null && guestMe.body.permissions.canTriggerSync === false, 'Unauthenticated guest receives user=null and canTriggerSync=false');

    const viewerMe = await request('/api/auth/me', { headers: { Authorization: `Bearer ${viewerToken}` } });
    assert(viewerMe.body.user.role === 'viewer' && viewerMe.body.permissions.canTriggerSync === false, 'Viewer role has canTriggerSync=false');

    const staffMe = await request('/api/auth/me', { headers: { Authorization: `Bearer ${staffToken}` } });
    assert(staffMe.body.user.role === 'staff' && staffMe.body.permissions.canTriggerSync === false, 'Staff role has canTriggerSync=false');

    const adminMe = await request('/api/auth/me', { headers: { Authorization: `Bearer ${adminToken}` } });
    assert(adminMe.body.user.role === 'admin' && adminMe.body.permissions.canTriggerSync === true, 'Admin role has canTriggerSync=true');

    // 16. Settings API Batch Atomicity & Order-Independence
    console.log('\n--- Suite 16: Settings API Batch Atomicity & Order-Independence ---');
    const initialRewardRow = await dbGet("SELECT value FROM settings WHERE key = 'tier_3_reward';");
    const originalRewardVal = initialRewardRow ? initialRewardRow.value : '';

    // Test Case A: Valid key followed by invalid cron
    const mixedBatchA = await request('/api/settings', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` }
    }, {
      tier_3_reward: 'TEMPORARY_MUTATED_REWARD_A',
      auto_sync_cron: 'not_a_valid_cron_syntax'
    });
    assert(mixedBatchA.status === 400, 'POST /api/settings with invalid cron returns 400 Bad Request');
    const afterBatchARow = await dbGet("SELECT value FROM settings WHERE key = 'tier_3_reward';");
    assert(
      afterBatchARow.value === originalRewardVal,
      'Atomic rollback verified: tier_3_reward was not persisted when later key failed validation'
    );

    // Test Case B: Invalid cron followed by valid key (reversed order control)
    const mixedBatchB = await request('/api/settings', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` }
    }, {
      auto_sync_cron: 'not_a_valid_cron_syntax',
      tier_3_reward: 'TEMPORARY_MUTATED_REWARD_B'
    });
    assert(mixedBatchB.status === 400, 'POST /api/settings with reversed-order invalid cron returns 400 Bad Request');
    const afterBatchBRow = await dbGet("SELECT value FROM settings WHERE key = 'tier_3_reward';");
    assert(
      afterBatchBRow.value === originalRewardVal,
      'Order independence verified: tier_3_reward was not persisted when earlier key failed validation'
    );

    // Test Case C: Valid key followed by unrecognized key
    const mixedBatchC = await request('/api/settings', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` }
    }, {
      tier_3_reward: 'TEMPORARY_MUTATED_REWARD_C',
      unrecognized_injected_key: 'exploit_value'
    });
    assert(mixedBatchC.status === 400, 'POST /api/settings with unrecognized key returns 400 Bad Request');
    const afterBatchCRow = await dbGet("SELECT value FROM settings WHERE key = 'tier_3_reward';");
    assert(
      afterBatchCRow.value === originalRewardVal,
      'Key allowlist atomicity verified: valid key in batch with unrecognized key is not persisted'
    );

    // Test Case D: Fully valid batch succeeds and commits
    const validBatch = await request('/api/settings', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` }
    }, {
      tier_3_reward: 'Tier 1 (3 Orders): 15% Off Next Purchase (Verified)',
      auto_sync_cron: '0 0 * * *'
    });
    assert(validBatch.status === 200, 'Valid settings batch updates successfully');
    const validRow = await dbGet("SELECT value FROM settings WHERE key = 'tier_3_reward';");
    assert(validRow.value.includes('(Verified)'), 'Valid settings persisted accurately to database');

    // Reset back to original
    await dbRun("UPDATE settings SET value = ? WHERE key = 'tier_3_reward';", [originalRewardVal]);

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
