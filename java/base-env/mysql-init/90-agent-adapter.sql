-- agent-adapter 自己的库和账号（docs/progress.md「接真实底座」）
-- 底座已有的库表一行不动；这里只新增一个库 agent_adapter 和两个账号
-- 本文件只用于本机 / 测试环境的 MySQL 初始化；生产库由 DBA 按同样的语句执行，口令另行设置

CREATE DATABASE IF NOT EXISTS agent_adapter DEFAULT CHARSET utf8mb4;

-- 只读账号：只能查底座的三个库（设计 §读写分离：只读账号 + 脱敏 + 行数上限）
CREATE USER IF NOT EXISTS 'agent_ro'@'%' IDENTIFIED BY 'agent_ro_dev_only';
GRANT SELECT ON big_market.* TO 'agent_ro'@'%';
GRANT SELECT ON big_market_01.* TO 'agent_ro'@'%';
GRANT SELECT ON big_market_02.* TO 'agent_ro'@'%';

-- 读写账号：只能写 agent_adapter 库（命令幂等表等），碰不到底座的库
CREATE USER IF NOT EXISTS 'agent_rw'@'%' IDENTIFIED BY 'agent_rw_dev_only';
GRANT SELECT, INSERT, UPDATE, DELETE ON agent_adapter.* TO 'agent_rw'@'%';

-- 配置写账号（plan-phase2.md D1）：只有命令网关的 Copilot 命令用，只能查、插入、更新底座的活动和策略配置表，
-- 不能删、不能改表结构、碰不到用户分库；故障注入器仍用自己的账号，互不复用
CREATE USER IF NOT EXISTS 'agent_cfg'@'%' IDENTIFIED BY 'agent_cfg_dev_only';
GRANT SELECT ON big_market.award TO 'agent_cfg'@'%';
GRANT SELECT, INSERT, UPDATE ON big_market.raffle_activity TO 'agent_cfg'@'%';
GRANT SELECT, INSERT, UPDATE ON big_market.raffle_activity_count TO 'agent_cfg'@'%';
GRANT SELECT, INSERT, UPDATE ON big_market.raffle_activity_sku TO 'agent_cfg'@'%';
GRANT SELECT, INSERT, UPDATE ON big_market.strategy TO 'agent_cfg'@'%';
GRANT SELECT, INSERT, UPDATE ON big_market.strategy_award TO 'agent_cfg'@'%';
GRANT SELECT, INSERT, UPDATE ON big_market.strategy_rule TO 'agent_cfg'@'%';
GRANT SELECT, INSERT, UPDATE ON big_market.rule_tree TO 'agent_cfg'@'%';
GRANT SELECT, INSERT, UPDATE ON big_market.rule_tree_node TO 'agent_cfg'@'%';
GRANT SELECT, INSERT, UPDATE ON big_market.rule_tree_node_line TO 'agent_cfg'@'%';
FLUSH PRIVILEGES;

USE agent_adapter;

-- 命令幂等表：同一个幂等键只执行一次，重放直接返回第一次的结果（设计 §断点恢复 2）
CREATE TABLE IF NOT EXISTS agent_command (
  id               BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  idempotency_key  VARCHAR(128) NOT NULL,
  command_type     VARCHAR(32)  NOT NULL,
  ticket_id        VARCHAR(64)  NOT NULL,
  payload_hash     CHAR(64)     NOT NULL,
  payload          JSON         NOT NULL,
  actor_user_id    VARCHAR(64)  NOT NULL,
  run_id           VARCHAR(64)  NOT NULL,
  step_id          VARCHAR(64)  NOT NULL,
  dry_run          TINYINT(1)   NOT NULL DEFAULT 0,
  status           VARCHAR(16)  NOT NULL,
  result           JSON         NULL,
  error            VARCHAR(512) NULL,
  create_time      DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  update_time      DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_idempotency_key (idempotency_key),
  KEY idx_ticket (ticket_id)
) COMMENT='命令网关幂等表';

-- 一键降级的窗口（运营页发起，底座 DCC 降级开关）：一次降级一行，到 expires_at_ms 自动恢复
-- 同一时间只能有一个进行中的窗口：进行中 open_slot = 1，结束后置 NULL（唯一索引允许多个 NULL）
CREATE TABLE IF NOT EXISTS agent_degrade_window (
  id               BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  idempotency_key  VARCHAR(128) NOT NULL,
  reason           VARCHAR(200) NOT NULL,
  opened_by        VARCHAR(64)  NOT NULL,
  opened_at_ms     BIGINT       NOT NULL,
  expires_at_ms    BIGINT       NOT NULL,
  closed_at_ms     BIGINT       NULL,
  closed_by        VARCHAR(64)  NULL,
  -- MANUAL 手动恢复 / AUTO 到点自动恢复 / FAILED 开关没打开
  close_reason     VARCHAR(16)  NULL,
  open_slot        TINYINT      NULL,
  create_time      DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_key (idempotency_key),
  UNIQUE KEY uq_open (open_slot)
) COMMENT='一键降级窗口';

-- 命令审计：每次提交都记一行（含被拒绝的）。被拒绝的不进幂等表，避免一个错误请求占住幂等键、挡住之后合法的审批
CREATE TABLE IF NOT EXISTS agent_command_audit (
  id               BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  idempotency_key  VARCHAR(128) NOT NULL,
  command_type     VARCHAR(32)  NOT NULL,
  payload_hash     CHAR(64)     NOT NULL,
  payload          JSON         NOT NULL,
  actor_user_id    VARCHAR(64)  NOT NULL,
  run_id           VARCHAR(64)  NOT NULL,
  dry_run          TINYINT(1)   NOT NULL DEFAULT 0,
  outcome          VARCHAR(16)  NOT NULL,
  message          VARCHAR(512) NULL,
  create_time      DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_key (idempotency_key)
) COMMENT='命令网关审计（每次提交一行）';

-- 已使用的审批票据：一张票只能用一次
CREATE TABLE IF NOT EXISTS agent_ticket_used (
  ticket_id   VARCHAR(64) NOT NULL PRIMARY KEY,
  used_time   DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
) COMMENT='审批票据使用记录';

-- 运维事件：消费者上下线、手工改 Redis、配置变更、装配等（底座没有这类记录，由运维侧 / 注入器写入）
CREATE TABLE IF NOT EXISTS agent_ops_event (
  id           BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  event_id     VARCHAR(64)  NOT NULL UNIQUE,
  activity_id  BIGINT       NULL,
  event_time   DATETIME(3)  NOT NULL,
  event_type   VARCHAR(32)  NOT NULL,
  target       VARCHAR(128) NOT NULL,
  detail       VARCHAR(512) NOT NULL,
  KEY idx_activity_time (activity_id, event_time)
) COMMENT='运维事件';

-- 配置变更记录：底座直接改表，不留变更历史；由命令网关 / 运维侧记录
CREATE TABLE IF NOT EXISTS agent_config_change (
  id           BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  change_id    VARCHAR(64)  NOT NULL UNIQUE,
  activity_id  BIGINT       NOT NULL,
  change_time  DATETIME(3)  NOT NULL,
  summary      VARCHAR(512) NOT NULL,
  KEY idx_activity (activity_id, change_time)
) COMMENT='活动配置变更记录';

-- 活动风险名单（设计 §风险名单节点；名单本身在 Redis Set，这里存明细和原因）
CREATE TABLE IF NOT EXISTS agent_risk_list (
  id           BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  activity_id  BIGINT       NOT NULL,
  user_id      VARCHAR(128) NOT NULL,
  risk_level   VARCHAR(16)  NOT NULL,
  listed_time  DATETIME(3)  NOT NULL,
  reason       VARCHAR(256) NOT NULL,
  UNIQUE KEY uq_activity_user (activity_id, user_id)
) COMMENT='活动风险名单';

-- 待发放表（设计 §先复核后发放：award_hold）
CREATE TABLE IF NOT EXISTS agent_award_hold (
  id           BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id      VARCHAR(128) NOT NULL,
  activity_id  BIGINT       NOT NULL,
  order_id     VARCHAR(12)  NOT NULL,
  award_id     INT          NOT NULL,
  status       VARCHAR(16)  NOT NULL,
  create_time  DATETIME(3)  NOT NULL,
  release_time DATETIME(3)  NOT NULL,
  UNIQUE KEY uq_order_award (order_id, award_id),
  KEY idx_user (user_id, activity_id)
) COMMENT='待发放表';

-- 抽奖决策索引：底座不落决策日志，但每次抽奖都会在应用日志里打出责任链、规则树每个节点的结果。
-- agent-adapter 只读地跟踪底座日志文件，按线程把同一次抽奖的几行拼起来，存成一行（S3 责任链 / S4 规则树 / S5 库存检查用）
CREATE TABLE IF NOT EXISTS agent_draw_decision (
  order_id           VARCHAR(32)  NOT NULL PRIMARY KEY,
  user_id            VARCHAR(128) NOT NULL,
  activity_id        BIGINT       NOT NULL,
  strategy_id        BIGINT       NULL,
  draw_time          DATETIME(3)  NOT NULL,
  -- 责任链最终节点：BLACKLIST / WEIGHT / DEFAULT
  chain_node         VARCHAR(16)  NULL,
  -- 责任链给出的奖品（DEFAULT 时为按概率抽中的候选奖品）
  chain_award_id     INT          NULL,
  -- 责任链接管（黑名单、权重）后不进规则树
  takeover           TINYINT(1)   NOT NULL DEFAULT 0,
  candidate_award_id INT          NULL,
  tree_id            VARCHAR(32)  NULL,
  -- 规则树经过的节点和结果码，形如 rule_lock:0000,rule_stock:0001
  tree_path          VARCHAR(256) NULL,
  award_id           INT          NULL,
  source_file        VARCHAR(256) NOT NULL,
  KEY idx_user (user_id, activity_id, draw_time),
  KEY idx_activity (activity_id, draw_time)
) COMMENT='抽奖决策索引（由底座应用日志解析）';

-- 日志跟踪进度：文件身份（inode）变了或文件变短视为已轮转，从头读
CREATE TABLE IF NOT EXISTS agent_log_offset (
  file_path    VARCHAR(256) NOT NULL PRIMARY KEY,
  file_key     VARCHAR(128) NOT NULL,
  read_offset  BIGINT       NOT NULL,
  update_time  DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
) COMMENT='底座日志跟踪进度';

-- 故障注入的撤销记录（只在测试环境用）：下一次注入前按这里把底座恢复原样
CREATE TABLE IF NOT EXISTS agent_inject_undo (
  id           BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  kind         VARCHAR(32)  NOT NULL,
  target       VARCHAR(256) NOT NULL,
  original     VARCHAR(256) NULL,
  create_time  DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
) COMMENT='故障注入撤销记录';

-- Copilot 建的活动（plan-phase2.md M11、D3、D4）：Copilot 只能管理这里登记过的活动。
-- config_hash 是活动全部配置行（不含随抽奖变化的剩余库存）的内容哈希，当 expectedRevision 用，也是每分钟比对的基线；
-- table_cells 是装配后查找表里每个奖品的格子数，用来发现有人绕过系统改了 Redis 概率表
CREATE TABLE IF NOT EXISTS agent_strategy_config (
  activity_id   BIGINT       NOT NULL PRIMARY KEY,
  strategy_id   BIGINT       NOT NULL UNIQUE,
  state         VARCHAR(16)  NOT NULL COMMENT 'ACTIVE / CLOSED',
  config_hash   CHAR(64)     NOT NULL,
  table_cells   JSON         NULL,
  award_extras  JSON         NOT NULL COMMENT '底座表里没有的奖品信息：成本区间、是否高价值',
  created_by    VARCHAR(64)  NOT NULL,
  run_id        VARCHAR(64)  NOT NULL,
  drift         VARCHAR(512) NULL COMMENT '最近一次比对发现的不一致；一致时为空',
  checked_at    DATETIME(3)  NULL,
  create_time   DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  update_time   DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
) COMMENT='Copilot 管理的活动';

-- 奖品的成本和是否高价值（plan-phase2.md M13；design §实时行为流水线 算什么）：底座的 award 表里没有这两项。
-- 实时指标流水线按它算发放成本、判断高价值档。Copilot 建的活动以 agent_strategy_config.award_extras 为准，这张表是其余活动（种子活动 100301）的默认值。
-- 积分按 1 积分 = 1 分钱计
CREATE TABLE IF NOT EXISTS agent_award_profile (
  award_id      INT          NOT NULL PRIMARY KEY,
  cost_min_fen  INT          NOT NULL,
  cost_max_fen  INT          NOT NULL,
  high_value    TINYINT      NOT NULL DEFAULT 0,
  update_time   DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
) COMMENT='奖品成本与高价值标记（流水线用）';

INSERT IGNORE INTO agent_award_profile (award_id, cost_min_fen, cost_max_fen, high_value) VALUES
  (100, 0, 0, 0),
  (101, 1, 100, 0),
  (102, 500, 500, 0),
  (103, 1000, 1000, 0),
  (104, 2000, 2000, 1),
  (105, 5000, 5000, 1),
  (106, 3000, 3000, 1),
  (107, 3000, 3000, 1),
  (108, 1000, 1000, 1);
