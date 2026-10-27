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
 * Standardize column keys to handle various Shopify & Google Sheets export variations
 */
function normalizeRow(row) {
  const normalized = {};
  for (const [key, val] of Object.entries(row)) {
    const cleanKey = key.trim().toLowerCase().replace(/[\s_-]+/g, '');
    normalized[cleanKey] = val;
  }

  const email = (
    normalized['email'] ||
    normalized['customeremail'] ||
    normalized['e-mail'] ||
    ''
  ).toString().trim().toLowerCase();

  let firstName = normalized['firstname'] || normalized['first'] || '';
  let lastName = normalized['lastname'] || normalized['last'] || '';
  
  if (!firstName && normalized['customer'] || normalized['name'] || normalized['customername']) {
    const fullName = (normalized['customer'] || normalized['name'] || normalized['customername']).toString().trim();
    const parts = fullName.split(' ');
    firstName = parts[0] || '';
    lastName = parts.slice(1).join(' ') || '';
  }

  const phone = (normalized['phone'] || normalized['phone-number'] || normalized['phonenumber'] || '').toString().trim();
  
  const rawOrders = (
    normalized['totalorders'] ||
    normalized['orderscount'] ||
    normalized['orders'] ||
    normalized['purchases'] ||
    normalized['numberofpurchases'] ||
    '0'
  );
  const totalOrders = parseInt(rawOrders, 10) || 0;

  const rawSpent = (
    normalized['totalspent'] ||
    normalized['spent'] ||
    normalized['totalamount'] ||
    '0'
  );
  const totalSpent = parseFloat(rawSpent.toString().replace(/[^0-9.-]+/g, '')) || 0.0;

  const shopifyId = (normalized['shopifycustomerid'] || normalized['customerid'] || normalized['id'] || '').toString();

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

  const normalizedKeys = rawKeys.map(k => k.trim().toLowerCase().replace(/[\s_-]+/g, ''));
  
  const hasEmail = normalizedKeys.some(k => k === 'email' || k === 'customeremail' || k === 'e-mail' || k === 'emailaddress');
  const hasShopifyId = normalizedKeys.some(k => k === 'shopifycustomerid' || k === 'customerid' || (k.includes('id') && k.includes('customer')));
  const hasCustomerName = normalizedKeys.some(k => k === 'firstname' || k === 'lastname' || k === 'customername' || k === 'customer' || k === 'name');
  const hasOrderStats = normalizedKeys.some(k => k.includes('order') || k.includes('purchase') || k.includes('spent') || k.includes('spentamount'));
  const hasPhone = normalizedKeys.some(k => k.includes('phone'));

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
async function generateExcelExport() {
  const customers = await dbAll(`
    SELECT * FROM customers ORDER BY total_orders DESC, id ASC;
  `);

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
    const ordersInCycle = c.current_cycle_orders;
    const tier3Status = ordersInCycle < 3 ? 'Locked' : (c.tier_3_claimed ? 'Claimed' : 'Ready to Claim');
    const tier6Status = ordersInCycle < 6 ? 'Locked' : (c.tier_6_claimed ? 'Claimed' : 'Ready to Claim');
    const tier9Status = ordersInCycle < 9 ? 'Locked' : (c.tier_9_claimed ? 'Claimed' : 'Ready to Claim (Cycle Max)');

    return {
      'Customer ID': c.id,
      'First Name': c.first_name,
      'Last Name': c.last_name,
      'Email': c.email,
      'Phone': c.phone || '',
      'Lifetime Purchases': c.total_orders,
      'Total Spend ($)': c.total_spent ? `$${c.total_spent.toFixed(2)}` : '$0.00',
      'Current Cycle #': c.current_cycle_number,
      'Cycle Purchases (0-9)': `${c.current_cycle_orders} / 9`,
      'Tier 1 (3 Orders) Reward': tier3Status,
      'Tier 2 (6 Orders) Reward': tier6Status,
      'Tier 3 (9 Orders) Reward': tier9Status,
      'Cycle Reset Status': ordersInCycle === 9 ? 'Cycle 9 Completed (Ready for Reset)' : 'In Progress',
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
    'Amount ($)': o.total_price ? `$${o.total_price.toFixed(2)}` : '$0.00',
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

  XLSX.utils.book_append_sheet(wb, wsCustomers, 'Loyalty Customers');
  XLSX.utils.book_append_sheet(wb, wsOrders, 'Orders History');
  XLSX.utils.book_append_sheet(wb, wsRedemptions, 'Reward Redemptions');

  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

/**
 * Generate CSV text for customers
 */
async function generateCsvExport() {
  const customers = await dbAll(`
    SELECT * FROM customers ORDER BY total_orders DESC, id ASC;
  `);

  const headers = [
    'Customer ID', 'First Name', 'Last Name', 'Email', 'Phone',
    'Lifetime Purchases', 'Total Spent', 'Current Cycle', 'Cycle Purchases (0-9)',
    'Tier 3 Status', 'Tier 6 Status', 'Tier 9 Status', 'Last Order Date', 'Notes'
  ];

  const lines = [headers.join(',')];

  for (const c of customers) {
    const ordersInCycle = c.current_cycle_orders;
    const tier3Status = ordersInCycle < 3 ? 'Locked' : (c.tier_3_claimed ? 'Claimed' : 'Ready to Claim');
    const tier6Status = ordersInCycle < 6 ? 'Locked' : (c.tier_6_claimed ? 'Claimed' : 'Ready to Claim');
    const tier9Status = ordersInCycle < 9 ? 'Locked' : (c.tier_9_claimed ? 'Claimed' : 'Ready to Claim (Cycle Max)');

    const row = [
      c.id,
      `"${(c.first_name || '').replace(/"/g, '""')}"`,
      `"${(c.last_name || '').replace(/"/g, '""')}"`,
      `"${(c.email || '').replace(/"/g, '""')}"`,
      `"${(c.phone || '').replace(/"/g, '""')}"`,
      c.total_orders,
      c.total_spent || 0,
      c.current_cycle_number,
      c.current_cycle_orders,
      `"${tier3Status}"`,
      `"${tier6Status}"`,
      `"${tier9Status}"`,
      `"${c.last_order_date || ''}"`,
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
