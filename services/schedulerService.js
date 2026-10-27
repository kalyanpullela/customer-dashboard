const cron = require('node-cron');
const { dbRun, dbGet } = require('../database');
const { syncFromShopify } = require('./importExportService');

let scheduledTask = null;
let currentCronExpression = '0 0 * * *'; // Default: Midnight every day (once a day)

/**
 * Executes the daily sync routine
 */
async function runDailySync(isManualTrigger = false) {
  const triggerType = isManualTrigger ? 'Manual Trigger' : 'Scheduled Daily';
  console.log(`[Scheduler] ⏰ Starting Shopify sync (${triggerType})...`);

  const nowIso = new Date().toISOString();
  try {
    const storeUrlSetting = await dbGet("SELECT value FROM settings WHERE key = 'shopify_store_url';");
    const tokenSetting = await dbGet("SELECT value FROM settings WHERE key = 'shopify_access_token';");

    const storeUrl = storeUrlSetting ? storeUrlSetting.value.trim() : '';
    const token = tokenSetting ? tokenSetting.value.trim() : '';

    if (!storeUrl || !token) {
      const msg = `Daily sync skipped: Shopify Store URL or API Token not configured.`;
      console.log(`[Scheduler] ⚠️ ${msg}`);
      await dbRun("INSERT OR REPLACE INTO settings (key, value) VALUES ('auto_sync_status', ?);", [`Idle: Credentials not configured yet (${nowIso})`]);
      await dbRun("INSERT OR REPLACE INTO settings (key, value) VALUES ('last_sync_time', ?);", [nowIso]);
      return { success: false, message: msg };
    }

    const result = await syncFromShopify(storeUrl, token);
    const successMsg = `Daily sync succeeded: ${result.shopifyCustomersCount} customers processed.`;
    console.log(`[Scheduler] ✅ ${successMsg}`);

    await dbRun("INSERT OR REPLACE INTO settings (key, value) VALUES ('auto_sync_status', ?);", [`Success: Synced ${result.shopifyCustomersCount} customers at ${nowIso}`]);
    await dbRun("INSERT OR REPLACE INTO settings (key, value) VALUES ('last_sync_time', ?);", [nowIso]);

    return { success: true, message: successMsg, ...result };
  } catch (err) {
    const errMsg = `Daily sync failed: ${err.message}`;
    console.error(`[Scheduler] ❌ ${errMsg}`);

    await dbRun("INSERT OR REPLACE INTO settings (key, value) VALUES ('auto_sync_status', ?);", [`Error: ${err.message} (${nowIso})`]);
    await dbRun("INSERT OR REPLACE INTO settings (key, value) VALUES ('last_sync_time', ?);", [nowIso]);

    return { success: false, error: err.message };
  }
}

/**
 * Initialize the daily scheduler
 */
async function initScheduler() {
  const enabledSetting = await dbGet("SELECT value FROM settings WHERE key = 'auto_sync_enabled';");
  const cronSetting = await dbGet("SELECT value FROM settings WHERE key = 'auto_sync_cron';");

  const isEnabled = enabledSetting ? enabledSetting.value === 'true' : true;
  currentCronExpression = cronSetting ? cronSetting.value : '0 0 * * *';

  if (scheduledTask) {
    scheduledTask.stop();
    scheduledTask = null;
  }

  if (isEnabled) {
    console.log(`[Scheduler] 🕒 Initializing automated daily sync with cron: "${currentCronExpression}" (Once a day)`);
    scheduledTask = cron.schedule(currentCronExpression, () => {
      runDailySync(false);
    });
  } else {
    console.log('[Scheduler] ⏸️ Automated daily sync is currently paused in settings.');
  }
}

/**
 * Update scheduler settings dynamically
 */
async function updateSchedule(cronExpression = '0 0 * * *', isEnabled = true) {
  currentCronExpression = cronExpression;
  await dbRun("INSERT OR REPLACE INTO settings (key, value) VALUES ('auto_sync_enabled', ?);", [isEnabled ? 'true' : 'false']);
  await dbRun("INSERT OR REPLACE INTO settings (key, value) VALUES ('auto_sync_cron', ?);", [cronExpression]);
  await initScheduler();
}

/**
 * Get current scheduler status
 */
async function getSchedulerStatus() {
  const enabledSetting = await dbGet("SELECT value FROM settings WHERE key = 'auto_sync_enabled';");
  const cronSetting = await dbGet("SELECT value FROM settings WHERE key = 'auto_sync_cron';");
  const statusSetting = await dbGet("SELECT value FROM settings WHERE key = 'auto_sync_status';");
  const lastSyncSetting = await dbGet("SELECT value FROM settings WHERE key = 'last_sync_time';");

  return {
    isEnabled: enabledSetting ? enabledSetting.value === 'true' : true,
    cronExpression: cronSetting ? cronSetting.value : currentCronExpression,
    statusText: statusSetting ? statusSetting.value : 'Scheduled: Daily',
    lastSyncTime: lastSyncSetting ? lastSyncSetting.value : null,
    isRunning: scheduledTask !== null
  };
}

module.exports = {
  initScheduler,
  runDailySync,
  updateSchedule,
  getSchedulerStatus
};
