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
        Inject inject) {

    public record Base(String jdbcPrefix, String roUser, String roPassword, int dbCount, int tbCount, String zone, String esUrl, String sendAwardQueue, String logPath, String logZone) {}

    public record Own(String jdbcUrl, String user, String password) {}

    public record HealthGate(int windowMin, double minSuccessRate, int minSamples, java.util.List<String> awardKeys) {}

    public record Inject(boolean enabled, String user, String password, String rabbitmqManagementUrl, String rabbitmqManagementAuth, String baseApiUrl) {}
}
