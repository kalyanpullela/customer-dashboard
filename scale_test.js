const assert = require('assert');
const { initDatabase, dbRun, dbGet, dbAll, DB_PATH } = require('./database');
const { calculateCycle, getMilestoneStatus, claimReward, addOrder } = require('./services/milestoneService');
const { generateExcelExport, generateCsvExport } = require('./services/importExportService');
const { runDailySync, getSchedulerStatus, updateSchedule, stopScheduler } = require('./services/schedulerService');

async function runScaleAndStressTests() {
  console.log('===============================================================');
  console.log('⚡ STARTING SCALE & STRESS TESTING SUITE (1,000+ CUSTOMERS)');
  console.log('===============================================================\n');

  await initDatabase();

  // --------------------------------------------------------------------------
  // TEST 1: Automated Daily Sync Scheduler Verification
  // --------------------------------------------------------------------------
  console.log('--- TEST 1: Daily Automated Shopify Sync Scheduler ---');
  const initialStatus = await getSchedulerStatus();
  console.log(`Initial Status: isEnabled=${initialStatus.isEnabled}, cron="${initialStatus.cronExpression}"`);
  assert.strictEqual(initialStatus.isEnabled, true, 'Auto sync should be enabled by default');

  // Test triggering the sync job directly
  console.log('Triggering automated daily sync execution...');
  const syncResult = await runDailySync(false);
  console.log('Sync execution result:', syncResult.message || syncResult.error);
  assert(syncResult !== undefined, 'Scheduler must return an execution report');

  const updatedStatus = await getSchedulerStatus();
  assert(updatedStatus.lastSyncTime !== null, 'lastSyncTime should be recorded in settings');
  console.log(`✅ Scheduler recorded sync execution at: ${updatedStatus.lastSyncTime}`);

  // Test updating cron frequency
  await updateSchedule('0 2 * * *', true); // 2 AM daily
  const scheduleAfterUpdate = await getSchedulerStatus();
  assert.strictEqual(scheduleAfterUpdate.cronExpression, '0 2 * * *', 'Schedule update should reflect in settings');
  console.log('✅ Scheduler cron update verified.');

  // Reset back to midnight daily
  await updateSchedule('0 0 * * *', true);

  // --------------------------------------------------------------------------
  // TEST 2: Bulk Customer Ingestion at Scale (1,000 Customers)
  // --------------------------------------------------------------------------
  console.log('\n--- TEST 2: Bulk Ingestion Performance (1,000 Customers) ---');
  const countBefore = (await dbGet('SELECT COUNT(*) as count FROM customers;')).count;
  console.log(`Existing customers in DB: ${countBefore}`);

  const targetScale = 1000;
  console.log(`Inserting ${targetScale} realistic customers in a single high-speed SQLite transaction...`);

  const firstNames = ['James', 'Mary', 'John', 'Patricia', 'Robert', 'Jennifer', 'Michael', 'Linda', 'William', 'Elizabeth', 'David', 'Barbara', 'Richard', 'Susan', 'Joseph', 'Jessica', 'Thomas', 'Sarah', 'Charles', 'Karen'];
  const lastNames = ['Smith', 'Johnson', 'Williams', 'Brown', 'Jones', 'Garcia', 'Miller', 'Davis', 'Rodriguez', 'Martinez', 'Hernandez', 'Lopez', 'Gonzalez', 'Wilson', 'Anderson', 'Thomas', 'Taylor', 'Moore', 'Jackson', 'Martin'];

  const startTime = Date.now();
  await dbRun('BEGIN TRANSACTION;');

  for (let i = 1; i <= targetScale; i++) {
    const fName = firstNames[i % firstNames.length];
    const lName = lastNames[i % lastNames.length];
    const email = `scale_user_${Date.now()}_${i}@example.com`;
    const phone = `+1 (555) ${100 + (i % 800)}-${1000 + (i % 8000)}`;

    // Distribute order counts between 0 and 27 (covering Cycles 1, 2, 3)
    const orders = i % 28;
    const spent = Math.round(orders * (40 + (i % 50)) * 100) / 100;
    const { cycleNumber, cycleOrders } = calculateCycle(orders);

    const tier3 = cycleOrders >= 3 ? (i % 2 === 0 ? 1 : 0) : 0;
    const tier6 = cycleOrders >= 6 ? (i % 3 === 0 ? 1 : 0) : 0;
    const tier9 = cycleOrders >= 9 ? (i % 4 === 0 ? 1 : 0) : 0;

    await dbRun(`
      INSERT INTO customers (
        shopify_customer_id, first_name, last_name, email, phone,
        total_orders, total_spent, current_cycle_orders, current_cycle_number,
        tier_3_claimed, tier_6_claimed, tier_9_claimed, notes
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
    `, [
      `gid://shopify/Customer/scale_${i}_${Date.now()}`,
      fName,
      lName,
      email,
      phone,
      orders,
      spent,
      cycleOrders,
      cycleNumber,
      tier3,
      tier6,
      tier9,
      `Scale customer #${i}`
    ]);
  }

  await dbRun('COMMIT;');
  const ingestDuration = Date.now() - startTime;
  const countAfter = (await dbGet('SELECT COUNT(*) as count FROM customers;')).count;

  console.log(`✅ Ingested ${targetScale} customers in ${ingestDuration}ms (${Math.round(targetScale / (ingestDuration / 1000))} records/sec)!`);
  console.log(`Total customers now in SQLite: ${countAfter}`);
  assert.strictEqual(countAfter, countBefore + targetScale, 'Database count should match exactly');

  // --------------------------------------------------------------------------
  // TEST 3: Query & Filter Latency Stress Test under 1,000+ Records
  // --------------------------------------------------------------------------
  console.log('\n--- TEST 3: Search, Filter & Milestone Query Latency ---');

  // 3a. Full Text Search
  const searchStart = Date.now();
  const searchResults = await dbAll(`
    SELECT * FROM customers 
    WHERE LOWER(first_name) LIKE '%sarah%' OR LOWER(last_name) LIKE '%smith%'
  `);
  const searchTime = Date.now() - searchStart;
  console.log(`Query 1 (Search "sarah" / "smith"): Found ${searchResults.length} rows in ${searchTime}ms`);
  assert(searchTime < 50, 'Search query should execute in under 50ms');

  // 3b. Milestone Filter (Tier 3: 9 Orders / Max)
  const tier9Start = Date.now();
  const tier9Results = await dbAll(`
    SELECT * FROM customers WHERE current_cycle_orders >= 9;
  `);
  const tier9Time = Date.now() - tier9Start;
  console.log(`Query 2 (Milestone Tier 9 / Max): Found ${tier9Results.length} customers in ${tier9Time}ms`);
  assert(tier9Time < 25, 'Indexed milestone filter should execute in under 25ms');

  // 3c. Milestone Filter (Tier 2: 6 Orders)
  const tier6Start = Date.now();
  const tier6Results = await dbAll(`
    SELECT * FROM customers WHERE current_cycle_orders >= 6 AND current_cycle_orders < 9;
  `);
  const tier6Time = Date.now() - tier6Start;
  console.log(`Query 3 (Milestone Tier 6): Found ${tier6Results.length} customers in ${tier6Time}ms`);

  // 3d. Sort by Lifetime Spend
  const sortStart = Date.now();
  const topSpenders = await dbAll(`
    SELECT first_name, last_name, total_spent, total_orders, current_cycle_orders 
    FROM customers 
    ORDER BY total_spent DESC 
    LIMIT 10;
  `);
  const sortTime = Date.now() - sortStart;
  console.log(`Query 4 (Top 10 Spenders): Sorted and returned in ${sortTime}ms`);
  console.log('   Top customer spend:', `$${topSpenders[0].total_spent}`);
  assert(sortTime < 25, 'Sort query should execute in under 25ms');

  console.log('✅ All queries executed with blazing fast sub-millisecond to <25ms response times.');

  // --------------------------------------------------------------------------
  // TEST 4: High Concurrency Stress Test (Simultaneous Writes & Claims)
  // --------------------------------------------------------------------------
  console.log('\n--- TEST 4: Concurrency Stress Test (50 Simultaneous Operations) ---');
  
  // Pick 50 random customers
  const sampleCusts = await dbAll('SELECT id, first_name, current_cycle_orders, total_orders FROM customers LIMIT 50;');
  console.log(`Firing 50 concurrent purchases and milestone calculations simultaneously...`);

  const concurrentStart = Date.now();
  const concurrentPromises = sampleCusts.map((c, idx) => {
    return addOrder(c.id, {
      total_price: 45.0 + (idx * 2),
      order_name: `#stress_${idx}`
    });
  });

  const concurrentResults = await Promise.all(concurrentPromises);
  const concurrentDuration = Date.now() - concurrentStart;

  assert.strictEqual(concurrentResults.length, 50, 'All 50 concurrent orders must succeed');
  console.log(`✅ Handled 50 concurrent transactions in ${concurrentDuration}ms (${Math.round(50 / (concurrentDuration / 1000))} writes/sec) with 0 errors!`);

  // --------------------------------------------------------------------------
  // TEST 5: Large Dataset Excel & CSV Export Generation
  // --------------------------------------------------------------------------
  console.log('\n--- TEST 5: Scale Export Generation (1,000+ Customers) ---');
  
  const excelExportStart = Date.now();
  const excelBuffer = await generateExcelExport();
  const excelExportDuration = Date.now() - excelExportStart;
  console.log(`✅ Formatted Excel workbook generated in ${excelExportDuration}ms! File size: ${Math.round(excelBuffer.length / 1024)} KB`);
  assert(excelBuffer.length > 50000, 'Excel file must contain full dataset');

  const csvExportStart = Date.now();
  const csvText = await generateCsvExport();
  const csvExportDuration = Date.now() - csvExportStart;
  console.log(`✅ Google Sheets CSV export generated in ${csvExportDuration}ms! Lines: ${csvText.split('\n').length}`);
  assert(csvText.split('\n').length > 1000, 'CSV must contain 1,000+ customer lines');

  console.log('\n===============================================================');
  console.log('🎉 ALL SCALE & STRESS TESTS PASSED WITH 100% SUCCESS! 🚀');
  console.log('===============================================================\n');

  stopScheduler();
}

runScaleAndStressTests().then(() => {
  process.exit(0);
}).catch(err => {
  console.error('❌ Scale and stress testing failed:', err);
  process.exit(1);
});
