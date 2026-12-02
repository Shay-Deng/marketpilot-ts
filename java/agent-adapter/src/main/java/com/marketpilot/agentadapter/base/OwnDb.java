package com.marketpilot.agentadapter.base;

import com.marketpilot.agentadapter.config.AdapterProperties;
import com.zaxxer.hikari.HikariConfig;
import com.zaxxer.hikari.HikariDataSource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.support.JdbcTransactionManager;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionTemplate;

// agent-adapter 自己的库（agent_adapter）：命令幂等表、票据、运维事件、风险名单、待发放表；账号碰不到底座的库
@Component
public class OwnDb {
    private final JdbcTemplate jdbc;
    private final TransactionTemplate tx;

    public OwnDb(AdapterProperties props) {
        HikariConfig c = new HikariConfig();
        c.setJdbcUrl(props.own().jdbcUrl() + "?useUnicode=true&characterEncoding=utf8&useSSL=false&allowPublicKeyRetrieval=true");
        c.setUsername(props.own().user());
        c.setPassword(props.own().password());
        c.setPoolName("agent-own");
        c.setMaximumPoolSize(5);
        c.setMinimumIdle(0);
        c.setInitializationFailTimeout(-1);
        c.setConnectionTimeout(3000);
        HikariDataSource ds = new HikariDataSource(c);
        this.jdbc = new JdbcTemplate(ds);
        this.tx = new TransactionTemplate(new JdbcTransactionManager(ds));
    }

    public JdbcTemplate jdbc() {
        return jdbc;
    }

    public TransactionTemplate tx() {
        return tx;
    }
}
