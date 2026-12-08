package com.marketpilot.agentadapter.config;

import org.springframework.boot.context.properties.ConfigurationProperties;

// application.yml 里 agent.* 的配置
@ConfigurationProperties(prefix = "agent")
public record AdapterProperties(
        String token,
        String ticketSecret,
        Base base,
        Own own,
        int awardTaskTimeoutMin,
        int maxRows,
        HealthGate healthGate,
        Inject inject,
        Copilot copilot,
        // 允许自动补发的奖品类型（award_key）：底座发放时用"中奖记录 create → completed"条件更新去重的类型
        java.util.List<String> reissueAwardKeys) {

    public record Base(String jdbcPrefix, String roUser, String roPassword, int dbCount, int tbCount, String zone, String esUrl, String sendAwardQueue, String logPath, String logZone) {}

    public record Own(String jdbcUrl, String user, String password) {}

    public record HealthGate(int windowMin, double minSuccessRate, int minSamples, java.util.List<String> awardKeys) {}

    // Copilot 写配置（plan-phase2.md D1）：受限账号只能写底座的活动和策略配置表
    public record Copilot(String writeUser, String writePassword, String baseApiUrl) {}

    public record Inject(boolean enabled, String user, String password, String rabbitmqManagementUrl, String rabbitmqManagementAuth, String baseApiUrl) {}
}
