-- 演示环境数据处理（待用户确认，见 docs/progress.md「底座子站点」）：不自动执行，确认后手动跑一次
-- 现象：底座种子数据里「签到返利-sku额度」（daily_behavior_rebate id=3）给的是 sku 9901，属于活动 100401，
--       而活动 100401 在 2026-10-06 就结束了。签到时这条返利消息过不了活动有效期校验，
--       底座的 send_rebate 消费者抛异常后消息被无限重投，堵住队列（故障注入的充值消息也在这个队列上），日志也会被刷爆。
-- 处理：像运营下线过期活动一样，把这条返利配置置为 close（底座只读 state='open' 的配置）。签到仍然发 10 积分。
-- 只改这一行数据的 state，不动表结构、不动代码。恢复见同目录 revert-close-expired-sign-sku-rebate.sql
-- 执行后还要清掉已经卡在 send_rebate 队列里的那条消息：rabbitmqctl purge_queue send_rebate
UPDATE big_market.daily_behavior_rebate
   SET state = 'close', update_time = NOW()
 WHERE id = 3 AND behavior_type = 'sign' AND rebate_type = 'sku' AND rebate_config = '9901' AND state = 'open';
