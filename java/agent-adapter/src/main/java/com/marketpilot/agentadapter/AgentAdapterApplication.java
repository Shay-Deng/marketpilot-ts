package com.marketpilot.agentadapter;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.context.properties.ConfigurationPropertiesScan;
import org.springframework.scheduling.annotation.EnableScheduling;

// agent-adapter 启动类：独立进程，连底座同一套 MySQL / Redis / ES / RabbitMQ，不加载底座的任何类
@SpringBootApplication
@ConfigurationPropertiesScan
// 定时任务：跟踪底座日志（decision.DecisionLogIndexer）
@EnableScheduling
public class AgentAdapterApplication {
    public static void main(String[] args) {
        SpringApplication.run(AgentAdapterApplication.class, args);
    }
}
