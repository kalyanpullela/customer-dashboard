const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const multer = require('multer');

const { initDatabase, dbAll, dbGet, dbRun, DB_PATH } = require('./database');
const { getMilestoneStatus, claimReward, unclaimReward, addOrder, calculateCycle } = require('./services/milestoneService');
const {
  parseFileBuffer,
  importCustomerRows,
  syncFromGoogleSheets,
  syncFromShopify,
  generateExcelExport,
  generateCsvExport
} = require('./services/importExportService');
const {
  initScheduler,
  runDailySync,
  updateSchedule,
  getSchedulerStatus
} = require('./services/schedulerService');

const app = express();
const PORT = process.env.PORT || 3000;

// Setup multer for memory storage file uploads
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 } // 25MB max
});

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Optional Staff-Only Authentication Protection
// If STAFF_PASSWORD environment variable is set, enforce authentication
app.use((req, res, next) => {
  const staffPassword = process.env.STAFF_PASSWORD;
  if (!staffPassword) {
    return next(); // Open access if no password configured (default for local dev)
  }

  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Basic ')) {
    res.setHeader('WWW-Authenticate', 'Basic realm="Staff Loyalty Dashboard (Staff Only)"');
    return res.status(401).send('Access denied. Staff credentials required.');
  }

  const credentials = Buffer.from(authHeader.split(' ')[1], 'base64').toString('utf8');
  const [user, pass] = credentials.split(':');

  if (pass === staffPassword) {
    return next();
  }

  res.setHeader('WWW-Authenticate', 'Basic realm="Staff Loyalty Dashboard (Staff Only)"');
  return res.status(401).send('Invalid staff password.');
});

const crypto = require('crypto');

function hashPassword(pwd) {
  return crypto.createHash('sha256').update(pwd).digest('hex');
}

// Session & Role identification middleware
app.use(async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    let token = null;

    if (authHeader && authHeader.startsWith('Bearer ')) {
      token = authHeader.split(' ')[1];
    } else if (req.headers['x-staff-token']) {
      token = req.headers['x-staff-token'];
    }

    if (token) {
      const session = await dbGet('SELECT * FROM staff_sessions WHERE token = ?;', [token]);
      if (session) {
        const user = await dbGet('SELECT id, username, name, role FROM staff_users WHERE id = ?;', [session.user_id]);
        if (user) {
          req.user = user;
          return next();
        }
      }
    }

    // Default fallback user (Store Administrator)
    req.user = { id: 1, username: 'admin', name: 'Store Administrator', role: 'admin' };
    next();
  } catch (err) {
    req.user = { id: 1, username: 'admin', name: 'Store Administrator', role: 'admin' };
    next();
  }
});

// Role Guard Middleware
function requireRole(allowedRoles = []) {
  return (req, res, next) => {
    const userRole = req.user ? req.user.role : 'viewer';
    if (!allowedRoles.includes(userRole)) {
      return res.status(403).json({
        error: `Permission denied. Role '${userRole}' is not authorized. Allowed roles: ${allowedRoles.join(', ')}`
      });
    }
    next();
  };
}

// Serve static frontend files
app.use(express.static(path.join(__dirname, 'public')));

// Helper: load all settings as an object
async function getSettingsMap() {
  const rows = await dbAll('SELECT key, value FROM settings;');
  const map = {};
  for (const r of rows) {
    map[r.key] = r.value;
  }
  return map;
}

// -----------------------------------------------------------------------------
// REST API ROUTES
// -----------------------------------------------------------------------------

// Dashboard KPI Analytics
app.get('/api/stats', async (req, res) => {
  try {
    const settings = await getSettingsMap();
    const customers = await dbAll('SELECT * FROM customers;');

    let totalCustomers = customers.length;
    let totalLifetimeOrders = 0;
    let totalSpend = 0.0;
    let atTier3Count = 0;
    let atTier6Count = 0;
    let atTier9Count = 0;
    let totalPendingRewards = 0;
    let totalCyclesCompleted = 0;

    customers.forEach(c => {
      totalLifetimeOrders += (c.total_orders || 0);
      totalSpend += (c.total_spent || 0.0);

      // Completed cycles
      if (c.total_orders >= 9) {
        totalCyclesCompleted += Math.floor(c.total_orders / 9);
      }

      const status = getMilestoneStatus(c, settings);
      totalPendingRewards += status.pendingRewardsCount;

      if (c.current_cycle_orders >= 9) atTier9Count++;
      else if (c.current_cycle_orders >= 6) atTier6Count++;
      else if (c.current_cycle_orders >= 3) atTier3Count++;
    });

    res.json({
      totalCustomers,
      totalLifetimeOrders,
      totalSpend: Math.round(totalSpend * 100) / 100,
      atTier3Count,
      atTier6Count,
      atTier9Count,
      totalPendingRewards,
      totalCyclesCompleted,
      dbPath: DB_PATH
    });
  } catch (err) {
    console.error('Error fetching stats:', err);
    res.status(500).json({ error: err.message });
  }
});

// Database info for DB Browser display
app.get('/api/database-info', async (req, res) => {
  try {
    const stats = fs.existsSync(DB_PATH) ? fs.statSync(DB_PATH) : null;
    const custCount = await dbGet('SELECT COUNT(*) as count FROM customers;');
    const orderCount = await dbGet('SELECT COUNT(*) as count FROM orders;');
    const redempCount = await dbGet('SELECT COUNT(*) as count FROM reward_redemptions;');

    res.json({
      dbPath: DB_PATH,
      fileName: path.basename(DB_PATH),
      fileSizeBytes: stats ? stats.size : 0,
      fileSizeKB: stats ? Math.round(stats.size / 1024) : 0,
      lastModified: stats ? stats.mtime : null,
      counts: {
        customers: custCount ? custCount.count : 0,
        orders: orderCount ? orderCount.count : 0,
        redemptions: redempCount ? redempCount.count : 0
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Customers List with Search & Filtering
app.get('/api/customers', async (req, res) => {
  try {
    const { search, tier, reward_status, cycle, sort } = req.query;
    const settings = await getSettingsMap();

    let sql = 'SELECT * FROM customers WHERE 1=1';
    const params = [];

    if (search && search.trim()) {
      const q = `%${search.trim().toLowerCase()}%`;
      sql += ' AND (LOWER(first_name) LIKE ? OR LOWER(last_name) LIKE ? OR LOWER(email) LIKE ? OR phone LIKE ?)';
      params.push(q, q, q, q);
    }

    if (tier && tier !== 'all') {
      const t = parseInt(tier, 10);
      if (t === 3) sql += ' AND current_cycle_orders >= 3 AND current_cycle_orders < 6';
      else if (t === 6) sql += ' AND current_cycle_orders >= 6 AND current_cycle_orders < 9';
      else if (t === 9) sql += ' AND current_cycle_orders >= 9';
    }

    if (cycle && cycle !== 'all') {
      sql += ' AND current_cycle_number = ?';
      params.push(parseInt(cycle, 10));
    }

    // Sorting
    switch (sort) {
      case 'orders_asc':
        sql += ' ORDER BY total_orders ASC';
        break;
      case 'spend_desc':
        sql += ' ORDER BY total_spent DESC';
        break;
      case 'cycle_orders_desc':
        sql += ' ORDER BY current_cycle_orders DESC, total_orders DESC';
        break;
      case 'name':
        sql += ' ORDER BY first_name ASC, last_name ASC';
        break;
      case 'orders_desc':
      default:
        sql += ' ORDER BY current_cycle_orders DESC, total_orders DESC, id DESC';
        break;
    }

    let customers = await dbAll(sql, params);

    // Enrich customers with milestone status
    let enriched = customers.map(c => {
      const milestone = getMilestoneStatus(c, settings);
      return {
        ...c,
        milestone
      };
    });

    // Reward status filter (post-enrichment)
    if (reward_status && reward_status !== 'all') {
      if (reward_status === 'pending') {
        enriched = enriched.filter(c => c.milestone.pendingRewardsCount > 0);
      } else if (reward_status === 'all_claimed') {
        enriched = enriched.filter(c => (
          (c.current_cycle_orders >= 3 ? c.tier_3_claimed : true) &&
          (c.current_cycle_orders >= 6 ? c.tier_6_claimed : true) &&
          (c.current_cycle_orders >= 9 ? c.tier_9_claimed : true) &&
          c.current_cycle_orders >= 3
        ));
      } else if (reward_status === 'max_cycle') {
        enriched = enriched.filter(c => c.current_cycle_orders === 9);
      }
    }

    const total = enriched.length;
    const page = parseInt(req.query.page, 10) || 1;
    const limitParam = req.query.limit;
    const isAll = limitParam === 'all';
    const limit = isAll ? total : (parseInt(limitParam, 10) || 50);
    const totalPages = isAll || total === 0 ? 1 : Math.ceil(total / limit);

    const startIndex = isAll ? 0 : (page - 1) * limit;
    const pagedCustomers = isAll ? enriched : enriched.slice(startIndex, startIndex + limit);

    res.json({
      total,
      page,
      limit: isAll ? 'all' : limit,
      totalPages,
      customers: pagedCustomers
    });
  } catch (err) {
    console.error('Error fetching customers:', err);
    res.status(500).json({ error: err.message });
  }
});

// Single Customer Profile with History
app.get('/api/customers/:id', async (req, res) => {
  try {
    const customerId = req.params.id;
    const customer = await dbGet('SELECT * FROM customers WHERE id = ?;', [customerId]);
    if (!customer) {
      return res.status(404).json({ error: 'Customer not found' });
    }

    const settings = await getSettingsMap();
    const milestone = getMilestoneStatus(customer, settings);

    const orders = await dbAll('SELECT * FROM orders WHERE customer_id = ? ORDER BY id DESC;', [customerId]);
    const redemptions = await dbAll('SELECT * FROM reward_redemptions WHERE customer_id = ? ORDER BY id DESC;', [customerId]);

    res.json({
      customer,
      milestone,
      orders,
      redemptions
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Auth Endpoints (RBAC)
app.post('/api/auth/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) {
      return res.status(400).json({ error: 'Username and password required' });
    }

    const hashed = hashPassword(password);
    const user = await dbGet(
      'SELECT id, username, name, role FROM staff_users WHERE LOWER(username) = LOWER(?) AND password_hash = ?;',
      [username.trim(), hashed]
    );

    if (!user) {
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    const token = crypto.randomBytes(32).toString('hex');
    await dbRun(
      'INSERT INTO staff_sessions (token, user_id, username, role) VALUES (?, ?, ?, ?);',
      [token, user.id, user.username, user.role]
    );

    res.json({
      success: true,
      token,
      user
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/auth/me', async (req, res) => {
  const role = req.user ? req.user.role : 'viewer';
  res.json({
    user: req.user,
    permissions: {
      canClaimRewards: ['admin', 'staff'].includes(role),
      canAddPurchases: ['admin', 'staff'].includes(role),
      canCreateCustomers: ['admin', 'staff'].includes(role),
      canManageSettings: ['admin'].includes(role),
      canTriggerSync: ['admin'].includes(role),
      canImportExport: ['admin', 'staff'].includes(role)
    }
  });
});

app.post('/api/auth/logout', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    const token = (authHeader && authHeader.startsWith('Bearer ')) ? authHeader.split(' ')[1] : req.headers['x-staff-token'];
    if (token) {
      await dbRun('DELETE FROM staff_sessions WHERE token = ?;', [token]);
    }
    res.json({ success: true, message: 'Logged out successfully' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Staff Management (Admin only)
app.get('/api/staff-users', requireRole(['admin']), async (req, res) => {
  try {
    const users = await dbAll('SELECT id, username, name, role, created_at FROM staff_users ORDER BY id ASC;');
    res.json(users);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/staff-users', requireRole(['admin']), async (req, res) => {
  try {
    const { username, name, role, password } = req.body;
    if (!username || !role || !password) {
      return res.status(400).json({ error: 'Username, role, and password required' });
    }
    const hashed = hashPassword(password);
    await dbRun(`
      INSERT INTO staff_users (username, name, role, password_hash)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(username) DO UPDATE SET name = excluded.name, role = excluded.role, password_hash = excluded.password_hash;
    `, [username.trim().toLowerCase(), name || username, role, hashed]);

    res.json({ success: true, message: `Staff user '${username}' saved with role '${role}'` });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Claim Reward for Tier (3, 6, 9) - Restricted to Admin & Staff
app.post('/api/customers/:id/claim', requireRole(['admin', 'staff']), async (req, res) => {
  try {
    const customerId = req.params.id;
    const { tier, notes } = req.body;
    const redeemedBy = req.user ? `${req.user.name} (${req.user.role})` : (req.body.redeemedBy || 'Staff');
    const result = await claimReward(customerId, tier, notes, redeemedBy);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Unclaim Reward (Rollback) - Restricted to Admin & Staff
app.post('/api/customers/:id/unclaim', requireRole(['admin', 'staff']), async (req, res) => {
  try {
    const customerId = req.params.id;
    const { tier } = req.body;
    const result = await unclaimReward(customerId, tier);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Add Purchase to Customer (Simulates Shopify new order / manual entry) - Restricted to Admin & Staff
app.post('/api/customers/:id/add-purchase', requireRole(['admin', 'staff']), async (req, res) => {
  try {
    const customerId = req.params.id;
    const { total_price, order_name, shopify_order_id } = req.body;
    const result = await addOrder(customerId, {
      total_price: parseFloat(total_price) || 50.0,
      order_name,
      shopify_order_id
    });
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Manual Add / Create Customer - Restricted to Admin & Staff
app.post('/api/customers', requireRole(['admin', 'staff']), async (req, res) => {
  try {
    const { first_name, last_name, email, phone, total_orders, total_spent, notes } = req.body;

    if (!email && !first_name) {
      return res.status(400).json({ error: 'First name or email is required' });
    }

    const orders = parseInt(total_orders, 10) || 0;
    const spent = parseFloat(total_spent) || 0.0;
    const { cycleNumber, cycleOrders } = calculateCycle(orders);

    const result = await dbRun(`
      INSERT INTO customers (
        shopify_customer_id, first_name, last_name, email, phone,
        total_orders, total_spent, current_cycle_orders, current_cycle_number,
        tier_3_claimed, tier_6_claimed, tier_9_claimed, notes
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?);
    `, [
      `manual_${Date.now()}`,
      first_name || '',
      last_name || '',
      email || `customer_${Date.now()}@example.com`,
      phone || '',
      orders,
      spent,
      cycleOrders,
      cycleNumber,
      notes || ''
    ]);

    res.status(201).json({ success: true, customerId: result.lastID });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// File Upload Import (Excel .xlsx/.xls or CSV)
app.post('/api/import/file', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded. Please select an Excel (.xlsx, .xls) or CSV (.csv) file.' });
    }

    const ext = path.extname(req.file.originalname || '').toLowerCase();
    const validExtensions = ['.xlsx', '.xls', '.csv'];
    if (!validExtensions.includes(ext)) {
      return res.status(400).json({
        error: `Unsupported file format "${ext || 'unknown'}". Please upload a valid Excel spreadsheet (.xlsx, .xls) or CSV (.csv) file.`
      });
    }

    let rows;
    try {
      rows = await parseFileBuffer(req.file.buffer, req.file.originalname);
    } catch (parseErr) {
      return res.status(400).json({
        error: `Unable to read spreadsheet: ${parseErr.message}`
      });
    }

    if (!rows || rows.length === 0) {
      return res.status(400).json({ error: 'The uploaded file contains no data rows or is empty.' });
    }

    const result = await importCustomerRows(rows);
    res.json({
      success: true,
      message: `Successfully processed ${result.totalProcessed} rows (Created: ${result.createdCount}, Updated: ${result.updatedCount})`,
      ...result
    });
  } catch (err) {
    console.error('File import error:', err.message);
    res.status(400).json({ error: err.message });
  }
});

// Google Sheets Sync
app.post('/api/import/google-sheets', async (req, res) => {
  try {
    const { sheetUrl } = req.body;
    const result = await syncFromGoogleSheets(sheetUrl);
    res.json({
      success: true,
      message: `Synced ${result.totalProcessed} customers from Google Sheets (Created: ${result.createdCount}, Updated: ${result.updatedCount})`,
      ...result
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Shopify Direct Sync
app.post('/api/sync/shopify', async (req, res) => {
  try {
    const { storeUrl, accessToken } = req.body;
    const result = await syncFromShopify(storeUrl, accessToken);
    res.json({
      success: true,
      message: `Successfully synced ${result.shopifyCustomersCount} customers directly from Shopify API!`,
      ...result
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Export to Excel (supports optional ?search=...&tier=...&cycle=... or full export)
app.get('/api/export/excel', async (req, res) => {
  try {
    const buffer = await generateExcelExport(req.query);
    
    // Also save a fresh copy directly to the project folder for local file access
    const isUnfiltered = !req.query.search && (!req.query.tier || req.query.tier === 'all') && (!req.query.cycle || req.query.cycle === 'all');
    if (isUnfiltered) {
      try {
        fs.writeFileSync(path.join(__dirname, 'customer_loyalty_dashboard.xlsx'), buffer);
      } catch (fsErr) {
        console.warn('Notice: Could not write local export copy:', fsErr.message);
      }
    }

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="customer_loyalty_dashboard.xlsx"');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.send(buffer);
  } catch (err) {
    console.error('Excel export error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Export to CSV (supports optional ?search=...&tier=...&cycle=... or full export)
app.get('/api/export/csv', async (req, res) => {
  try {
    const csvContent = await generateCsvExport(req.query);

    // Also save a fresh copy directly to the project folder for local file access
    const isUnfiltered = !req.query.search && (!req.query.tier || req.query.tier === 'all') && (!req.query.cycle || req.query.cycle === 'all');
    if (isUnfiltered) {
      try {
        fs.writeFileSync(path.join(__dirname, 'customer_loyalty_export.csv'), csvContent, 'utf8');
      } catch (fsErr) {
        console.warn('Notice: Could not write local CSV export copy:', fsErr.message);
      }
    }

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="customer_loyalty_export.csv"');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.send(csvContent);
  } catch (err) {
    console.error('CSV export error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Settings Read/Write
app.get('/api/settings', async (req, res) => {
  try {
    const map = await getSettingsMap();
    res.json(map);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/settings', requireRole(['admin']), async (req, res) => {
  try {
    const updates = req.body;
    for (const [key, val] of Object.entries(updates)) {
      await dbRun('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?);', [key, val]);
    }
    res.json({ success: true, message: 'Settings saved successfully' });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Scheduler Status and Controls
app.get('/api/sync/status', async (req, res) => {
  try {
    const status = await getSchedulerStatus();
    res.json(status);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/sync/auto-trigger', requireRole(['admin']), async (req, res) => {
  try {
    const result = await runDailySync(true);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/sync/schedule', requireRole(['admin']), async (req, res) => {
  try {
    const { cronExpression, isEnabled } = req.body;
    await updateSchedule(cronExpression, isEnabled);
    res.json({ success: true, message: 'Daily sync schedule updated successfully' });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Scale Testing Endpoint: Generate bulk realistic customers for stress testing
app.post('/api/scale-test/generate', requireRole(['admin']), async (req, res) => {
  try {
    const count = Math.min(parseInt(req.body.count, 10) || 1000, 5000);
    const startTime = Date.now();

    console.log(`[Scale Test] 🚀 Generating ${count} customers for performance stress testing...`);

    const firstNames = ['James', 'Mary', 'John', 'Patricia', 'Robert', 'Jennifer', 'Michael', 'Linda', 'William', 'Elizabeth', 'David', 'Barbara', 'Richard', 'Susan', 'Joseph', 'Jessica', 'Thomas', 'Sarah', 'Charles', 'Karen', 'Christopher', 'Nancy', 'Daniel', 'Lisa', 'Matthew', 'Betty', 'Anthony', 'Margaret', 'Mark', 'Sandra'];
    const lastNames = ['Smith', 'Johnson', 'Williams', 'Brown', 'Jones', 'Garcia', 'Miller', 'Davis', 'Rodriguez', 'Martinez', 'Hernandez', 'Lopez', 'Gonzalez', 'Wilson', 'Anderson', 'Thomas', 'Taylor', 'Moore', 'Jackson', 'Martin', 'Lee', 'Perez', 'Thompson', 'White', 'Harris', 'Sanchez', 'Clark', 'Ramirez', 'Lewis', 'Robinson'];

    await dbRun('BEGIN TRANSACTION;');

    for (let i = 1; i <= count; i++) {
      const fName = firstNames[Math.floor(Math.random() * firstNames.length)];
      const lName = lastNames[Math.floor(Math.random() * lastNames.length)];
      const email = `customer_${Date.now()}_${i}@scaletest.com`;
      const phone = `+1 (555) ${String(100 + (i % 900))}-${String(1000 + (i % 9000))}`;

      // Distribute purchases across all cycle stages: 0 to 36 lifetime purchases
      // This creates realistic variety: in-progress, Tier 3 unlocked, Tier 6 unlocked, Tier 9 / reset ready, and multi-cycle customers!
      const totalOrders = Math.floor(Math.random() * 28);
      const totalSpent = Math.round(totalOrders * (35 + Math.random() * 80) * 100) / 100;

      const { cycleNumber, cycleOrders } = calculateCycle(totalOrders);

      const tier3Claimed = cycleOrders >= 3 ? (Math.random() > 0.3 ? 1 : 0) : 0;
      const tier6Claimed = cycleOrders >= 6 ? (Math.random() > 0.4 ? 1 : 0) : 0;
      const tier9Claimed = cycleOrders >= 9 ? (Math.random() > 0.5 ? 1 : 0) : 0;

      await dbRun(`
        INSERT INTO customers (
          shopify_customer_id, first_name, last_name, email, phone,
          total_orders, total_spent, current_cycle_orders, current_cycle_number,
          tier_3_claimed, tier_6_claimed, tier_9_claimed, notes
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
      `, [
        `gid://shopify/Customer/scale_${Date.now()}_${i}`,
        fName,
        lName,
        email,
        phone,
        totalOrders,
        totalSpent,
        cycleOrders,
        cycleNumber,
        tier3Claimed,
        tier6Claimed,
        tier9Claimed,
        `Scale test record #${i}`
      ]);
    }

    await dbRun('COMMIT;');

    const durationMs = Date.now() - startTime;
    console.log(`[Scale Test] ✅ Successfully generated ${count} customers in ${durationMs}ms!`);

    res.json({
      success: true,
      message: `Generated ${count} customers in ${durationMs}ms!`,
      count,
      durationMs,
      ratePerSec: Math.round((count / (durationMs / 1000)))
    });
  } catch (err) {
    await dbRun('ROLLBACK;').catch(() => {});
    res.status(500).json({ error: err.message });
  }
});

// Start Server and initialize SQLite DB & Daily Scheduler
initDatabase()
  .then(async () => {
    // Initialize background daily sync scheduler
    await initScheduler();

    app.listen(PORT, () => {
      console.log(`====================================================`);
      console.log(`🚀 Customer Loyalty Dashboard is running!`);
      console.log(`🌐 Local URL: http://localhost:${PORT}`);
      console.log(`💾 SQLite DB: ${DB_PATH}`);
      console.log(`   (Open this file anytime in DB Browser for SQLite)`);
      console.log(`🕒 Auto-Sync: Daily automated Shopify sync active`);
      console.log(`====================================================`);
    });
  })
  .catch(err => {
    console.error('Failed to start server:', err);
  });

module.exports = app;
