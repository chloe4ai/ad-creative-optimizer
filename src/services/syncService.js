import cron from 'node-cron';
import { adapterFactory } from '../adapters/index.js';
import { FatiguePredictor } from './prediction.js';
import { AlertService } from './alertService.js';
import { accountCredentials } from './tokenCrypto.js';

export class SyncService {
  constructor(db, config = {}) {
    this.db = db;
    this.predictor = new FatiguePredictor();
    this.alertService = new AlertService(config.alert);
    this.platforms = config.platforms || ['google', 'meta', 'tiktok'];
    // 可注入，测试时用 stub adapter
    this.adapterFactory = config.adapterFactory || adapterFactory;
  }

  /**
   * 同步单个账户的创意数据
   */
  async syncAccount(platform, accountConfig) {
    const adapter = this.adapterFactory(platform, accountConfig);
    const creatives = await adapter.getCreatives(accountConfig.accountId);

    const results = [];

    for (const creative of creatives) {
      try {
        // 获取最近30天数据
        const endDate = new Date().toISOString().split('T')[0];
        const startDate = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];

        const dailyMetrics = await adapter.getDailyMetrics(
          creative.id,
          startDate,
          endDate
        );

        // 预测疲劳 —— 必须带上平台，否则一律套用 Meta 的频次上限 5
        const prediction = this.predictor.predict(dailyMetrics, {
          platform: creative.platform || platform,
        });

        // 检查是否需要预警
        const previousPrediction = await this.getPreviousPrediction(creative.platform || platform, creative.id);
        const { alert } = await this.alertService.checkAndAlert(
          { ...creative, platform: creative.platform || platform },
          dailyMetrics,
          previousPrediction
        );

        // 存储结果
        await this.storeCreativeData(creative, dailyMetrics, prediction, alert);

        results.push({
          creativeId: creative.id,
          platform,
          status: 'success',
          prediction,
        });
      } catch (error) {
        console.error(`Error syncing creative ${creative.id}:`, error.message);
        results.push({
          creativeId: creative.id,
          platform,
          status: 'error',
          error: error.message,
        });
      }
    }

    return results;
  }

  /**
   * 同步所有活跃账户
   */
  async syncAllAccounts() {
    const { rows: accounts } = await this.db.query(
      'SELECT * FROM ad_accounts WHERE is_active = true'
    );
    const results = [];

    for (const account of accounts) {
      // 与 accounts.js 的手动同步保持同一套字段映射（token 在这里解密）
      const result = await this.syncAccount(account.platform, accountCredentials(account));
      results.push(...result);
    }

    return results;
  }

  /**
   * 获取上一次的预测结果（用于比较）
   * creativeId is the ad platform's id; predictions and alerts are keyed by our own, so go
   * through creatives. last_alert_type is the latest fatigue alert since the creative was
   * last healthy: a recovery ends the episode, and the next decline may alert again.
   */
  async getPreviousPrediction(platform, creativeId) {
    const result = await this.db.query(
      `SELECT p.*, (
         SELECT a.alert_type FROM alerts a
         WHERE a.creative_id = p.creative_id
           AND a.alert_type IN ('fatigue_warning', 'fatigue_detected')
           AND a.created_at > COALESCE(
             (SELECT MAX(h.predicted_at) FROM predictions h
              WHERE h.creative_id = p.creative_id AND h.status = 'healthy'),
             '-infinity'::timestamp)
         ORDER BY a.created_at DESC
         LIMIT 1
       ) AS last_alert_type
       FROM predictions p
       JOIN creatives c ON c.id = p.creative_id
       WHERE c.platform = $1 AND c.creative_id = $2
       ORDER BY p.predicted_at DESC
       LIMIT 1`,
      [platform, creativeId]
    );
    // DB 行是 snake_case（days_remaining），统一成预测结果的形状再比较
    return FatiguePredictor.normalizePrediction(result.rows[0]);
  }

  /**
   * 存储创意数据到数据库
   */
  async storeCreativeData(creative, dailyMetrics, prediction, alert) {
    // Upsert creative
    const creativeResult = await this.db.query(
      `INSERT INTO creatives (
        platform, creative_id, ad_account_id, creative_type,
        url, thumbnail_url, headline, description,
        impressions_total, clicks_total, conversions_total, spend_total,
        last_checked_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW())
      ON CONFLICT (platform, creative_id)
      DO UPDATE SET
        impressions_total = $9,
        clicks_total = $10,
        conversions_total = $11,
        spend_total = $12,
        last_checked_at = NOW()
      RETURNING id`,
      [
        creative.platform,
        creative.id,
        creative.adAccountId,
        creative.type,
        creative.url,
        creative.thumbnail,
        creative.headline,
        creative.description,
        dailyMetrics.reduce((sum, d) => sum + d.impressions, 0),
        dailyMetrics.reduce((sum, d) => sum + d.clicks, 0),
        dailyMetrics.reduce((sum, d) => sum + d.conversions, 0),
        dailyMetrics.reduce((sum, d) => sum + d.spend, 0),
      ]
    );

    const creativeDbId = creativeResult.rows[0].id;

    // Insert daily metrics
    for (const day of dailyMetrics) {
      await this.db.query(
        `INSERT INTO daily_metrics (
          creative_id, metric_date, impressions, clicks,
          conversions, spend, ctr, cvr, frequency, roas, cpc
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
        ON CONFLICT (creative_id, metric_date)
        DO UPDATE SET
          impressions = $3, clicks = $4, conversions = $5,
          spend = $6, ctr = $7, cvr = $8, frequency = $9, roas = $10, cpc = $11`,
        [
          creativeDbId,
          day.date,
          day.impressions,
          day.clicks,
          day.conversions,
          day.spend,
          day.ctr,
          day.cvr,
          day.frequency || 0,
          day.roas || 0,
          day.cpc || 0,
        ]
      );
    }

    // Insert prediction
    await this.db.query(
      `INSERT INTO predictions (
        creative_id, fatigue_date, confidence,
        days_remaining, status, recommendation
      ) VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        creativeDbId,
        prediction.fatigueDate,
        prediction.confidence,
        prediction.daysRemaining,
        prediction.status,
        prediction.recommendation,
      ]
    );

    // Insert alert if exists
    if (alert) {
      await this.db.query(
        `INSERT INTO alerts (
          creative_id, alert_type, severity, message, metrics_snapshot
        ) VALUES ($1, $2, $3, $4, $5)`,
        [
          creativeDbId,
          alert.type,
          alert.severity,
          alert.message,
          JSON.stringify(alert),
        ]
      );
    }
  }

  /**
   * 启动定时同步任务
   */
  startScheduledSync(schedule = '0 */6 * * *') {
    // Every 6 hours
    cron.schedule(schedule, async () => {
      try {
        console.log('Starting scheduled sync...');
        const results = await this.syncAllAccounts();
        console.log(`Sync completed. Processed ${results.length} creatives.`);
      } catch (error) {
        console.error('Scheduled sync failed:', error);
      }
    });

    console.log(`Scheduled sync started with cron: ${schedule}`);
  }
}

export default SyncService;
