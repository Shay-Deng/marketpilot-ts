package com.marketpilot.agentadapter.base;

import com.marketpilot.agentadapter.config.AdapterProperties;
import com.zaxxer.hikari.HikariConfig;
import com.zaxxer.hikari.HikariDataSource;
import java.time.Instant;
import java.time.LocalDateTime;
import java.time.ZoneId;
import java.util.ArrayList;
import java.util.List;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

// 底座库的只读访问：db00 = big_market（配置库），db01 / db02 = 分库；账号只有 SELECT 权限
@Component
public class BaseDb {
    private final JdbcTemplate config;
    private final List<JdbcTemplate> shards = new ArrayList<>();
    private final ShardRouter router;
    private final ZoneId zone;

    public BaseDb(AdapterProperties props) {
        AdapterProperties.Base b = props.base();
        this.router = new ShardRouter(b.dbCount(), b.tbCount());
        this.zone = ZoneId.of(b.zone());
        this.config = new JdbcTemplate(pool(b, "big_market"));
        for (int i = 1; i <= b.dbCount(); i++) {
            shards.add(new JdbcTemplate(pool(b, String.format("big_market_%02d", i))));
        }
        // 每个查询最多返回 max-rows 行（设计 §读写分离：行数上限）
        config.setMaxRows(props.maxRows());
        shards.forEach(t -> t.setMaxRows(props.maxRows()));
    }

    private static HikariDataSource pool(AdapterProperties.Base b, String db) {
        HikariConfig c = new HikariConfig();
        c.setJdbcUrl(b.jdbcPrefix() + "/" + db + "?useUnicode=true&characterEncoding=utf8&useSSL=false&allowPublicKeyRetrieval=true");
        c.setUsername(b.roUser());
        c.setPassword(b.roPassword());
        c.setPoolName("base-" + db);
        c.setMaximumPoolSize(5);
        c.setMinimumIdle(0);
        c.setReadOnly(true);
        // 底座起不来时不阻塞本服务启动；查询时再报 TRANSIENT
        c.setInitializationFailTimeout(-1);
        c.setConnectionTimeout(3000);
        return new HikariDataSource(c);
    }

    // 配置库（活动、策略、规则树、奖品）
    public JdbcTemplate config() {
        return config;
    }

    // 用户所在分库
    public JdbcTemplate shardOf(String userId) {
        return shards.get(router.route(userId).db() - 1);
    }

    // 第 i 个分库（1 开始），按活动统计时遍历全部分片
    public JdbcTemplate shard(int db) {
        return shards.get(db - 1);
    }

    public ShardRouter router() {
        return router;
    }

    // 用户所在分表的表名，如 user_award_record_002
    public String table(String base, String userId) {
        return base + "_" + router.route(userId).tbSuffix();
    }

    // 底座 DATETIME（墙上时间）→ UTC ISO 字符串
    public String iso(LocalDateTime t) {
        return t == null ? null : t.atZone(zone).toInstant().toString();
    }

    // UTC ISO 字符串 → 底座墙上时间，用作 SQL 参数
    public LocalDateTime local(String iso) {
        return LocalDateTime.ofInstant(Instant.parse(iso), zone);
    }

    public ZoneId zone() {
        return zone;
    }
}
