const XLSX = require('xlsx');
const csv = require('csv-parser');
const { Readable } = require('stream');
const { dbRun, dbGet, dbAll } = require('../database');
const { calculateCycle } = require('./milestoneService');

/**
 * Parses an Excel or CSV buffer into an array of objects
 */
function parseFileBuffer(buffer, originalFilename = '') {
  const isCsv = originalFilename.toLowerCase().endsWith('.csv');

  if (isCsv) {
    return new Promise((resolve, reject) => {
      const results = [];
      const stream = Readable.from(buffer.toString('utf8'));
      stream
        .pipe(csv())
        .on('data', (data) => results.push(data))
        .on('end', () => resolve(results))
        .on('error', (err) => reject(new Error('Invalid or corrupted CSV file: ' + err.message)));
    });
  } else {
    try {
      // Excel file (.xlsx, .xls)
      const workbook = XLSX.read(buffer, { type: 'buffer' });
      if (!workbook.SheetNames || workbook.SheetNames.length === 0) {
        return Promise.reject(new Error('Excel workbook contains no sheets.'));
      }
      const sheetName = workbook.SheetNames[0];
      const sheet = workbook.Sheets[sheetName];
      const rows = XLSX.utils.sheet_to_json(sheet, { defval: '' });
      return Promise.resolve(rows);
    } catch (err) {
      return Promise.reject(new Error('Unable to parse Excel spreadsheet. The file is corrupted or not a valid Excel format.'));
    }
  }
}

/**
 * Standardize column keys to handle various Shopify, Google Sheets, & Dashboard export variations
 */
function normalizeRow(row) {
  const normalized = {};
  for (const [key, val] of Object.entries(row)) {
    if (val === undefined || val === null) continue;
    // Strip spaces, underscores, hyphens, parentheses, hashes, and dollar signs
    const cleanKey = key.trim().toLowerCase().replace(/[\s_\-()#$]+/g, '');
    normalized[cleanKey] = val;
  }

  const email = (
    normalized['email'] ||
    normalized['customeremail'] ||
    normalized['emailaddress'] ||
    normalized['emailid'] ||
    normalized['e-mail'] ||
    ''
  ).toString().trim().toLowerCase();

  let firstName = normalized['firstname'] || normalized['first'] || '';
  let lastName = normalized['lastname'] || normalized['last'] || '';
  
  if (!firstName && (normalized['customer'] || normalized['name'] || normalized['customername'] || normalized['fullname'])) {
    const fullName = (normalized['customer'] || normalized['name'] || normalized['customername'] || normalized['fullname']).toString().trim();
    const parts = fullName.split(' ');
    firstName = parts[0] || '';
    lastName = parts.slice(1).join(' ') || '';
  }

  const phone = (normalized['phone'] || normalized['phonenumber'] || normalized['cellphone'] || normalized['mobile'] || '').toString().trim();
  
  // Find orders from multiple potential column headers (including "Lifetime Purchases" from our dashboard export)
  let rawOrders = (
    normalized['lifetimepurchases'] ||
    normalized['lifetimeorders'] ||
    normalized['totalorders'] ||
    normalized['orderscount'] ||
    normalized['orders'] ||
    normalized['purchases'] ||
    normalized['numberofpurchases'] ||
    normalized['ordercount'] ||
    normalized['purchasecount']
  );

  // If not found directly, inspect keys for order/purchase metrics
  if (rawOrders === undefined) {
    for (const [k, v] of Object.entries(normalized)) {
      if ((k.includes('purchase') || k.includes('order')) && !k.includes('date') && !k.includes('id') && !k.includes('cycle') && !k.includes('price')) {
        rawOrders = v;
        break;
      }
    }
  }
  const totalOrders = parseInt(rawOrders, 10) || 0;

  // Find total spend (including "Total Spend ($)" from our dashboard export)
  let rawSpent = (
    normalized['totalspent'] ||
    normalized['totalspend'] ||
    normalized['spent'] ||
    normalized['totalamount'] ||
    normalized['lifetimeamount'] ||
    normalized['spend'] ||
    normalized['amount']
  );

  if (rawSpent === undefined) {
    for (const [k, v] of Object.entries(normalized)) {
      if ((k.includes('spent') || k.includes('spend') || k.includes('amount') || k.includes('price')) && !k.includes('date') && !k.includes('id')) {
        rawSpent = v;
        break;
      }
    }
  }
  const totalSpent = parseFloat((rawSpent || 0).toString().replace(/[^0-9.-]+/g, '')) || 0.0;

  const shopifyId = (normalized['shopifycustomerid'] || normalized['customerid'] || normalized['shopifyid'] || normalized['id'] || '').toString();

  return {
    shopifyId,
    firstName: firstName.toString().trim(),
    lastName: lastName.toString().trim(),
    email,
    phone,
    totalOrders,
    totalSpent,
    notes: normalized['note'] || normalized['notes'] || ''
  };
}

/**
 * Validates whether the dataset contains customer-specific columns
 */
function validateCustomerColumns(sampleRow) {
  if (!sampleRow || typeof sampleRow !== 'object') return false;
  
  const rawKeys = Object.keys(sampleRow);
  if (rawKeys.length === 0) return false;

  const normalizedKeys = rawKeys.map(k => k.trim().toLowerCase().replace(/[\s_\-()#$]+/g, ''));
  
  const hasEmail = normalizedKeys.some(k => k.includes('email') || k === 'e-mail');
  const hasShopifyId = normalizedKeys.some(k => k.includes('customerid') || k.includes('shopifyid') || (k.includes('id') && k.includes('customer')));
  const hasCustomerName = normalizedKeys.some(k => k === 'firstname' || k === 'lastname' || k === 'customername' || k === 'customer' || k === 'name');
  const hasOrderStats = normalizedKeys.some(k => k.includes('order') || k.includes('purchase') || k.includes('spend') || k.includes('spent') || k.includes('amount'));
  const hasPhone = normalizedKeys.some(k => k.includes('phone') || k.includes('mobile'));

  // Must have either:
  // 1) An email column
  // 2) A customer ID column
  // 3) A customer name or phone column accompanied by order, spend, or email metrics
  return hasEmail || hasShopifyId || ((hasCustomerName || hasPhone) && hasOrderStats);
}

/**
 * Ingest customer list into SQLite DB
 */
async function importCustomerRows(rows) {
  if (!rows || rows.length === 0) {
    throw new Error('The uploaded file contains no data rows or is empty.');
  }

  // Validate headers on the first non-empty row
  const firstRow = rows.find(r => r && typeof r === 'object' && Object.keys(r).length > 0);
  if (!firstRow || !validateCustomerColumns(firstRow)) {
    const foundColumns = firstRow ? Object.keys(firstRow).slice(0, 6).join(', ') : 'None';
    throw new Error(
      `Unrelated file detected. The uploaded sheet does not contain recognized customer columns (such as Email, Customer ID, First Name, Orders). Detected columns: [${foundColumns}]. No data was imported.`
    );
  }

  let createdCount = 0;
  let updatedCount = 0;
  let skippedCount = 0;

  for (const raw of rows) {
    const data = normalizeRow(raw);
    
    // Ignore rows that don't have an email, shopifyId, or name
    if (!data.email && !data.shopifyId && !data.firstName) {
      skippedCount++;
      continue;
    }

    // Basic email format check
    if (data.email && !data.email.includes('@')) {
      data.email = '';
    }

    if (!data.email && !data.shopifyId && !data.firstName) {
      skippedCount++;
      continue;
    }

    const { cycleNumber, cycleOrders } = calculateCycle(data.totalOrders);

    // Look for existing customer by email or shopify_id
    let existing = null;
    if (data.email) {
      existing = await dbGet('SELECT * FROM customers WHERE email = ?;', [data.email]);
    }
    if (!existing && data.shopifyId) {
      existing = await dbGet('SELECT * FROM customers WHERE shopify_customer_id = ?;', [data.shopifyId]);
    }

    if (existing) {
      // Update customer
      const tier3Claimed = (existing.current_cycle_number === cycleNumber) ? existing.tier_3_claimed : 0;
      const tier6Claimed = (existing.current_cycle_number === cycleNumber) ? existing.tier_6_claimed : 0;
      const tier9Claimed = (existing.current_cycle_number === cycleNumber) ? existing.tier_9_claimed : 0;

      await dbRun(`
        UPDATE customers 
        SET first_name = COALESCE(NULLIF(?, ''), first_name),
            last_name = COALESCE(NULLIF(?, ''), last_name),
            phone = COALESCE(NULLIF(?, ''), phone),
            total_orders = ?,
            total_spent = ?,
            current_cycle_orders = ?,
            current_cycle_number = ?,
            tier_3_claimed = ?,
            tier_6_claimed = ?,
            tier_9_claimed = ?,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?;
      `, [
        data.firstName, data.lastName, data.phone,
        data.totalOrders, data.totalSpent,
        cycleOrders, cycleNumber,
        tier3Claimed, tier6Claimed, tier9Claimed,
        existing.id
      ]);
      updatedCount++;
    } else {
      // Create new customer
      await dbRun(`
        INSERT INTO customers (
          shopify_customer_id, first_name, last_name, email, phone,
          total_orders, total_spent, current_cycle_orders, current_cycle_number,
          tier_3_claimed, tier_6_claimed, tier_9_claimed, notes
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?);
      `, [
        data.shopifyId || `local_${Date.now()}_${Math.random().toString(36).substr(2, 5)}`,
        data.firstName || 'Customer',
        data.lastName || '',
        data.email || `customer_${Date.now()}@placeholder.com`,
        data.phone,
        data.totalOrders,
        data.totalSpent,
        cycleOrders,
        cycleNumber,
        data.notes
      ]);
      createdCount++;
    }
  }

  if (createdCount === 0 && updatedCount === 0) {
    throw new Error('No valid customer records could be identified in the uploaded file. Please verify that your sheet contains customer information with Email or Name and Order counts.');
  }

  return { createdCount, updatedCount, skippedCount, totalProcessed: rows.length };
}

/**
 * Fetch and import data from a published Google Sheets CSV URL
 */
async function syncFromGoogleSheets(sheetUrl) {
  if (!sheetUrl) {
    throw new Error('Google Sheets URL is required.');
  }

  // Convert standard Google Docs spreadsheet URL to CSV export URL if needed
  let exportUrl = sheetUrl.trim();
  if (exportUrl.includes('/edit')) {
    exportUrl = exportUrl.replace(/\/edit.*$/, '/export?format=csv');
  }

  const response = await fetch(exportUrl);
  if (!response.ok) {
    throw new Error(`Failed to fetch Google Sheet. HTTP status: ${response.status} ${response.statusText}`);
  }

  const csvText = await response.text();
  const buffer = Buffer.from(csvText, 'utf8');
  const rows = await parseFileBuffer(buffer, 'sheet.csv');

  const result = await importCustomerRows(rows);

  // Save successful URL to settings
  await dbRun(`INSERT OR REPLACE INTO settings (key, value) VALUES ('google_sheets_url', ?);`, [sheetUrl]);

  return result;
}

/**
 * Sync directly from Shopify REST Admin API
 */
async function syncFromShopify(customDomain = null, customToken = null) {
  const storeUrlSetting = await dbGet("SELECT value FROM settings WHERE key = 'shopify_store_url';");
  const tokenSetting = await dbGet("SELECT value FROM settings WHERE key = 'shopify_access_token';");

  let storeUrl = (customDomain || (storeUrlSetting ? storeUrlSetting.value : '')).trim();
  let token = (customToken || (tokenSetting ? tokenSetting.value : '')).trim();

  if (!storeUrl || !token) {
    throw new Error('Shopify Store URL and Admin Access Token are required. Please configure them in Settings or provide them in the request.');
  }

  // Clean domain format: e.g., 'your-store.myshopify.com'
  storeUrl = storeUrl.replace(/^https?:\/\//, '').replace(/\/$/, '');

  const endpoint = `https://${storeUrl}/admin/api/2024-01/customers.json?limit=250`;
  const response = await fetch(endpoint, {
    headers: {
      'X-Shopify-Access-Token': token,
      'Content-Type': 'application/json'
    }
  });

  if (!response.ok) {
    const errorBody = await response.text();
    throw new Error(`Shopify API error (${response.status}): ${errorBody || response.statusText}`);
  }

  const data = await response.json();
  const shopifyCustomers = data.customers || [];

  const rows = shopifyCustomers.map(sc => ({
    shopifyId: `gid://shopify/Customer/${sc.id}`,
    firstName: sc.first_name || '',
    lastName: sc.last_name || '',
    email: sc.email || '',
    phone: sc.phone || '',
    totalOrders: sc.orders_count || 0,
    totalSpent: parseFloat(sc.total_spent || 0.0),
    notes: sc.note || ''
  }));

  const result = await importCustomerRows(rows);

  // Save settings
  await dbRun(`INSERT OR REPLACE INTO settings (key, value) VALUES ('shopify_store_url', ?);`, [storeUrl]);
  await dbRun(`INSERT OR REPLACE INTO settings (key, value) VALUES ('shopify_access_token', ?);`, [token]);

  return { ...result, shopifyCustomersCount: shopifyCustomers.length };
}

/**
 * Generate formatted Excel Workbook buffer for all customer loyalty data
 */
async function generateExcelExport(filters = {}) {
  let sql = 'SELECT * FROM customers WHERE 1=1';
  const params = [];

  if (filters.search && filters.search.trim()) {
    const q = `%${filters.search.trim().toLowerCase()}%`;
    sql += ' AND (LOWER(first_name) LIKE ? OR LOWER(last_name) LIKE ? OR LOWER(email) LIKE ? OR phone LIKE ?)';
    params.push(q, q, q, q);
  }

  if (filters.tier && filters.tier !== 'all') {
    const t = parseInt(filters.tier, 10);
    if (t === 3) sql += ' AND current_cycle_orders >= 3 AND current_cycle_orders < 6';
    else if (t === 6) sql += ' AND current_cycle_orders >= 6 AND current_cycle_orders < 9';
    else if (t === 9) sql += ' AND current_cycle_orders >= 9';
  }

  if (filters.cycle && filters.cycle !== 'all') {
    sql += ' AND current_cycle_number = ?';
    params.push(parseInt(filters.cycle, 10));
  }

  sql += ' ORDER BY total_orders DESC, id ASC;';
  const customers = await dbAll(sql, params);

  const orders = await dbAll(`
    SELECT o.*, c.first_name, c.last_name, c.email 
    FROM orders o 
    JOIN customers c ON o.customer_id = c.id 
    ORDER BY o.id DESC;
  `);

  const redemptions = await dbAll(`
    SELECT r.*, c.first_name, c.last_name, c.email 
    FROM reward_redemptions r 
    JOIN customers c ON r.customer_id = c.id 
    ORDER BY r.id DESC;
  `);

  // Transform customers sheet
  const customerRows = customers.map(c => {
    const { cycleNumber, cycleOrders } = calculateCycle(c.total_orders);
    const tier3Status = cycleOrders < 3 ? 'Locked' : (c.tier_3_claimed ? 'Claimed' : 'Ready to Claim');
    const tier6Status = cycleOrders < 6 ? 'Locked' : (c.tier_6_claimed ? 'Claimed' : 'Ready to Claim');
    const tier9Status = cycleOrders < 9 ? 'Locked' : (c.tier_9_claimed ? 'Claimed' : 'Ready to Claim (Cycle Max)');

    return {
      'Customer ID': c.id,
      'First Name': c.first_name || '',
      'Last Name': c.last_name || '',
      'Email': c.email || '',
      'Phone': c.phone || '',
      'Lifetime Purchases': c.total_orders,
      'Total Spend ($)': c.total_spent ? `$${Number(c.total_spent).toFixed(2)}` : '$0.00',
      'Current Cycle #': cycleNumber,
      'Cycle Purchases (0-9)': `${cycleOrders} / 9`,
      'Tier 1 (3 Orders) Reward': tier3Status,
      'Tier 2 (6 Orders) Reward': tier6Status,
      'Tier 3 (9 Orders) Reward': tier9Status,
      'Cycle Reset Status': cycleOrders === 9 ? 'Cycle 9 Completed (Ready for Reset)' : 'In Progress',
      'Last Order Date': c.last_order_date || 'N/A',
      'Notes': c.notes || ''
    };
  });

  // Transform orders sheet
  const orderRows = orders.map(o => ({
    'Order ID': o.id,
    'Shopify Order ID': o.shopify_order_id || 'N/A',
    'Order Reference': o.order_name || `Order #${o.id}`,
    'Customer Name': `${o.first_name || ''} ${o.last_name || ''}`.trim(),
    'Customer Email': o.email,
    'Order Date': o.order_date,
    'Amount ($)': o.total_price ? `$${Number(o.total_price).toFixed(2)}` : '$0.00',
    'Cycle Number': o.cycle_number,
    'Order Number in Cycle (1-9)': o.cycle_order_number
  }));

  // Transform redemptions sheet
  const redemptionRows = redemptions.map(r => ({
    'Redemption ID': r.id,
    'Customer Name': `${r.first_name || ''} ${r.last_name || ''}`.trim(),
    'Customer Email': r.email,
    'Reward Tier': `Tier ${r.tier} (${r.tier} Orders Milestone)`,
    'Cycle Number': r.cycle_number,
    'Reward Title': r.reward_name,
    'Status': r.status,
    'Redeemed At': r.redeemed_at,
    'Redeemed By': r.redeemed_by || 'Admin',
    'Notes': r.notes || ''
  }));

  const wb = XLSX.utils.book_new();

  const wsCustomers = XLSX.utils.json_to_sheet(customerRows);
  const wsOrders = XLSX.utils.json_to_sheet(orderRows);
  const wsRedemptions = XLSX.utils.json_to_sheet(redemptionRows);

  // Set generous column widths so data is never truncated in Microsoft Excel
  wsCustomers['!cols'] = [
    { wch: 14 }, // Customer ID
    { wch: 16 }, // First Name
    { wch: 16 }, // Last Name
    { wch: 34 }, // Email
    { wch: 20 }, // Phone
    { wch: 18 }, // Lifetime Purchases
    { wch: 16 }, // Total Spend ($)
    { wch: 16 }, // Current Cycle #
    { wch: 22 }, // Cycle Purchases (0-9)
    { wch: 26 }, // Tier 1 Reward
    { wch: 26 }, // Tier 2 Reward
    { wch: 28 }, // Tier 3 Reward
    { wch: 34 }, // Cycle Reset Status
    { wch: 22 }, // Last Order Date
    { wch: 36 }  // Notes
  ];

  wsOrders['!cols'] = [
    { wch: 12 }, { wch: 28 }, { wch: 20 }, { wch: 22 },
    { wch: 32 }, { wch: 22 }, { wch: 14 }, { wch: 14 }, { wch: 26 }
  ];

  wsRedemptions['!cols'] = [
    { wch: 14 }, { wch: 22 }, { wch: 32 }, { wch: 26 },
    { wch: 14 }, { wch: 40 }, { wch: 14 }, { wch: 22 }, { wch: 22 }, { wch: 30 }
  ];

  XLSX.utils.book_append_sheet(wb, wsCustomers, 'Loyalty Customers');
  XLSX.utils.book_append_sheet(wb, wsOrders, 'Orders History');
  XLSX.utils.book_append_sheet(wb, wsRedemptions, 'Reward Redemptions');

  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

/**
 * Generate CSV text for customers
 */
async function generateCsvExport(filters = {}) {
  let sql = 'SELECT * FROM customers WHERE 1=1';
  const params = [];

  if (filters.search && filters.search.trim()) {
    const q = `%${filters.search.trim().toLowerCase()}%`;
    sql += ' AND (LOWER(first_name) LIKE ? OR LOWER(last_name) LIKE ? OR LOWER(email) LIKE ? OR phone LIKE ?)';
    params.push(q, q, q, q);
  }

  if (filters.tier && filters.tier !== 'all') {
    const t = parseInt(filters.tier, 10);
    if (t === 3) sql += ' AND current_cycle_orders >= 3 AND current_cycle_orders < 6';
    else if (t === 6) sql += ' AND current_cycle_orders >= 6 AND current_cycle_orders < 9';
    else if (t === 9) sql += ' AND current_cycle_orders >= 9';
  }

  if (filters.cycle && filters.cycle !== 'all') {
    sql += ' AND current_cycle_number = ?';
    params.push(parseInt(filters.cycle, 10));
  }

  sql += ' ORDER BY total_orders DESC, id ASC;';
  const customers = await dbAll(sql, params);

  const headers = [
    'Customer ID', 'First Name', 'Last Name', 'Email', 'Phone',
    'Lifetime Purchases', 'Total Spent', 'Current Cycle', 'Cycle Purchases (0-9)',
    'Tier 3 Status', 'Tier 6 Status', 'Tier 9 Status', 'Last Order Date', 'Notes'
  ];

  const lines = [headers.join(',')];

  for (const c of customers) {
    const { cycleNumber, cycleOrders } = calculateCycle(c.total_orders);
    const tier3Status = cycleOrders < 3 ? 'Locked' : (c.tier_3_claimed ? 'Claimed' : 'Ready to Claim');
    const tier6Status = cycleOrders < 6 ? 'Locked' : (c.tier_6_claimed ? 'Claimed' : 'Ready to Claim');
    const tier9Status = cycleOrders < 9 ? 'Locked' : (c.tier_9_claimed ? 'Claimed' : 'Ready to Claim (Cycle Max)');

    const row = [
      c.id,
      `"${(c.first_name || '').replace(/"/g, '""')}"`,
      `"${(c.last_name || '').replace(/"/g, '""')}"`,
      `"${(c.email || '').replace(/"/g, '""')}"`,
      `"${(c.phone || '').replace(/"/g, '""')}"`,
      c.total_orders,
      c.total_spent || 0,
      cycleNumber,
      cycleOrders,
      `"${tier3Status}"`,
      `"${tier6Status}"`,
      `"${tier9Status}"`,
      `"${c.last_order_date || 'N/A'}"`,
      `"${(c.notes || '').replace(/"/g, '""')}"`
    ];
    lines.push(row.join(','));
  }

  return lines.join('\n');
}

module.exports = {
  parseFileBuffer,
  importCustomerRows,
  syncFromGoogleSheets,
  syncFromShopify,
  generateExcelExport,
  generateCsvExport
};
