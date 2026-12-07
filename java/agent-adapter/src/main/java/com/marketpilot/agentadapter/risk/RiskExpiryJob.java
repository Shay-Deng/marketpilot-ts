package com.marketpilot.agentadapter.risk;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

// 风控中台（mock）的过期任务：每分钟把到期的画像改成 EXPIRED，并记一条 EXPIRE 变更（真实中台自己做这件事）
@Component
public class RiskExpiryJob {
    private static final Logger log = LoggerFactory.getLogger(RiskExpiryJob.class);
    private final RiskPlatformRepository repo;

    public RiskExpiryJob(RiskPlatformRepository repo) {
        this.repo = repo;
    }

    @Scheduled(fixedDelay = 60_000, initialDelay = 30_000)
    public void run() {
        try {
            int n = repo.expireDue(500);
            if (n > 0) log.info("风控中台（mock）过期画像 {} 条", n);
        } catch (Exception e) {
            log.warn("风控中台（mock）过期任务失败：{}", e.getMessage());
        }
    }
}
