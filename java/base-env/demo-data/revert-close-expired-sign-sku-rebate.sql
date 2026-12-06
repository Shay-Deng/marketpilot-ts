-- 恢复 close-expired-sign-sku-rebate.sql 改动的那一行
UPDATE big_market.daily_behavior_rebate
   SET state = 'open', update_time = NOW()
 WHERE id = 3 AND behavior_type = 'sign' AND rebate_type = 'sku' AND rebate_config = '9901' AND state = 'close';
