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

-- ---------------------------------------------------------------------------------------------
-- 外部系统的 mock（plan-phase2.md M12；design §风控中台接口与数据模型、§排除地推误伤）：
-- 风控中台和增长 / 渠道系统都不是本项目的东西，大营销也没有。这里单独建一个库 mock_platform 扮演它们，
-- 读接口和真实中台同一套（换中台只换适配器）；数据由行为模拟器（R1–R5 剧本）写入。
CREATE DATABASE IF NOT EXISTS mock_platform DEFAULT CHARSET utf8mb4;
GRANT SELECT, INSERT, UPDATE ON mock_platform.* TO 'agent_rw'@'%';
FLUSH PRIVILEGES;

USE mock_platform;

-- 风险画像：每个主体、每个场景一行；过期、撤销不删行，保留审计
CREATE TABLE IF NOT EXISTS risk_profile (
  id               BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  subject_type     VARCHAR(16)  NOT NULL COMMENT 'ACCOUNT / DEVICE / IP / PHONE',
  subject_value    VARCHAR(128) NOT NULL COMMENT '账号为 userId；设备为中台设备指纹 ID；手机号为 SHA-256',
  scene            VARCHAR(16)  NOT NULL COMMENT 'MARKETING / REGISTER / LOGIN / ALL',
  risk_score       INT          NOT NULL,
  risk_level       VARCHAR(16)  NOT NULL COMMENT 'LOW / MEDIUM / MEDIUM_HIGH / HIGH',
  suggestion       VARCHAR(8)   NOT NULL COMMENT 'PASS / VERIFY / REJECT',
  risk_labels      JSON         NOT NULL,
  hit_reasons      JSON         NOT NULL,
  gang_id          VARCHAR(32)  NULL,
  gang_size        INT          NULL,
  source           VARCHAR(16)  NOT NULL COMMENT 'MODEL / RULE / MANUAL / FEEDBACK',
  strategy_version VARCHAR(32)  NOT NULL,
  first_hit_at     DATETIME(3)  NOT NULL,
  last_hit_at      DATETIME(3)  NOT NULL,
  expire_at        DATETIME(3)  NULL COMMENT '为空表示永久（人工标记）',
  status           VARCHAR(16)  NOT NULL COMMENT 'ACTIVE / EXPIRED / REVOKED',
  version          INT          NOT NULL,
  ext              JSON         NULL,
  updated_at       DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_subject_scene (subject_type, subject_value, scene),
  KEY idx_status_expire (status, expire_at)
) COMMENT='风控中台（mock）：风险画像';

-- 变更流水：使用方按 seq 增量同步；新增、升降级、过期、撤销都是一条
CREATE TABLE IF NOT EXISTS risk_change_log (
  seq            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  subject_type   VARCHAR(16)  NOT NULL,
  subject_value  VARCHAR(128) NOT NULL,
  scene          VARCHAR(16)  NOT NULL,
  op             VARCHAR(8)   NOT NULL COMMENT 'UPSERT / EXPIRE / REVOKE',
  risk_level     VARCHAR(16)  NOT NULL,
  risk_labels    JSON         NOT NULL,
  gang_id        VARCHAR(32)  NULL,
  status         VARCHAR(16)  NOT NULL,
  expire_at      DATETIME(3)  NULL,
  version        INT          NOT NULL,
  changed_at     DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
) COMMENT='风控中台（mock）：画像变更流水';

-- 团伙概况：共享属性只计数，不给原值
CREATE TABLE IF NOT EXISTS risk_gang (
  gang_id         VARCHAR(32)  NOT NULL PRIMARY KEY,
  main_labels     JSON         NOT NULL,
  size            INT          NOT NULL,
  shared_devices  INT          NOT NULL,
  ip_segments     INT          NOT NULL,
  addresses       INT          NOT NULL,
  first_seen_at   DATETIME(3)  NOT NULL,
  last_active_at  DATETIME(3)  NOT NULL,
  status          VARCHAR(16)  NOT NULL COMMENT 'ACTIVE / DISBANDED',
  updated_at      DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
) COMMENT='风控中台（mock）：团伙';

-- 拉新计划（增长 / 渠道系统 mock）：渠道码、推广员、区域、时间窗、预计规模、负责人
CREATE TABLE IF NOT EXISTS acq_plan (
  plan_id        VARCHAR(32)  NOT NULL PRIMARY KEY,
  channel_code   VARCHAR(32)  NOT NULL UNIQUE,
  promoter       VARCHAR(64)  NOT NULL,
  region         VARCHAR(64)  NOT NULL,
  activity_id    BIGINT       NULL COMMENT '为空表示不限活动',
  window_start   DATETIME(3)  NOT NULL,
  window_end     DATETIME(3)  NOT NULL,
  expected_size  INT          NOT NULL,
  owner          VARCHAR(64)  NOT NULL,
  status         VARCHAR(16)  NOT NULL COMMENT 'ACTIVE / CLOSED',
  create_time    DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
) COMMENT='增长 / 渠道系统（mock）：拉新计划';

-- 注册归因：区分地推和羊毛党靠一人一机、接码号、注册节奏、地址变形、注册后是否正常使用
CREATE TABLE IF NOT EXISTS acq_registration (
  user_id         VARCHAR(128) NOT NULL PRIMARY KEY,
  registered_at   DATETIME(3)  NOT NULL,
  channel_code    VARCHAR(32)  NULL COMMENT '为空表示自然注册',
  plan_id         VARCHAR(32)  NULL,
  promoter        VARCHAR(64)  NULL,
  region          VARCHAR(64)  NOT NULL,
  device_id       VARCHAR(64)  NOT NULL COMMENT '中台设备指纹 ID',
  device_model    VARCHAR(64)  NOT NULL,
  ip_segment      VARCHAR(32)  NOT NULL COMMENT '只保留 /24',
  phone_kind      VARCHAR(16)  NOT NULL COMMENT 'CARRIER / VIRTUAL / SMS_PLATFORM',
  address_key     VARCHAR(64)  NOT NULL COMMENT '收货地址归一后的键：同一地址的变形写法归一到同一个键',
  address_variant INT          NOT NULL COMMENT '同一地址的第几种写法（0 表示原样）',
  active_days_7d  INT          NOT NULL COMMENT '注册后 7 天内有使用的天数',
  KEY idx_plan (plan_id),
  KEY idx_device (device_id)
) COMMENT='增长 / 渠道系统（mock）：注册归因';

-- ---------------------------------------------------------------------------------------------
-- 处置记录（plan-phase2.md M16、D5；design §本项目自己的表 activity_risk_action）：
-- 研判建议、审批通过后由命令网关写入；带处置依据快照（当时的画像 version、等级、标签、命中原因），撤销不删行
USE agent_adapter;

CREATE TABLE IF NOT EXISTS activity_risk_action (
  id                BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  action_id         VARCHAR(64)  NOT NULL COMMENT '审批卡编号（一张卡一批账号）',
  activity_id       BIGINT       NOT NULL,
  user_id           VARCHAR(128) NOT NULL,
  action_type       VARCHAR(32)  NOT NULL COMMENT 'ADD_TO_RISK_LIST',
  snapshot          JSON         NOT NULL COMMENT '处置依据快照：画像 version、等级、标签、命中原因',
  member_reason     VARCHAR(256) NOT NULL COMMENT '入选原因（群体证据，代码写）',
  expire_at         DATETIME(3)  NULL,
  idempotency_key   VARCHAR(128) NOT NULL,
  ticket_id         VARCHAR(64)  NOT NULL,
  approver          VARCHAR(128) NOT NULL,
  status            VARCHAR(16)  NOT NULL COMMENT 'ACTIVE / EXPIRED / REVOKED',
  blacklist_written TINYINT      NOT NULL DEFAULT 0 COMMENT '是否同时写进了策略的黑名单规则（D5）',
  revoke_source     VARCHAR(128) NULL COMMENT '撤销来源：申诉 ID 或人工',
  run_id            VARCHAR(64)  NULL,
  created_at        DATETIME(3)  NOT NULL,
  revoked_at        DATETIME(3)  NULL,
  UNIQUE KEY uq_action_user (action_id, user_id),
  KEY idx_activity_status (activity_id, status, user_id)
) COMMENT='活动风险处置记录';
